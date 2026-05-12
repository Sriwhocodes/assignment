import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 7);
const DATA_DIR = process.env.DATA_DIR || join(__dirname, "data");
const DB_PATH = process.env.DATABASE_PATH || join(DATA_DIR, "team-task-manager.sqlite");
const PUBLIC_DIR = join(__dirname, "public");
const STATUS_VALUES = ["todo", "in_progress", "review", "done"];
const PRIORITY_VALUES = ["low", "medium", "high"];

mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA foreign_keys = ON");
db.exec("PRAGMA journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('Admin', 'Member')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    due_date TEXT,
    created_by INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
  );

  CREATE TABLE IF NOT EXISTS project_members (
    project_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (project_id, user_id),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    assigned_to INTEGER,
    status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'in_progress', 'review', 'done')),
    priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
    due_date TEXT,
    created_by INTEGER NOT NULL,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
    FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL,
    FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT
  );
`);

class HttpError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function one(sql, ...params) {
  return db.prepare(sql).get(...params);
}

function many(sql, ...params) {
  return db.prepare(sql).all(...params);
}

function run(sql, ...params) {
  return db.prepare(sql).run(...params);
}

function transaction(work) {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function noContent(res) {
  res.writeHead(204, { "Cache-Control": "no-store" });
  res.end();
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new HttpError(413, "Request body is too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }

      try {
        const parsed = JSON.parse(raw);
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
          reject(new HttpError(400, "JSON body must be an object"));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, "Invalid JSON body"));
      }
    });

    req.on("error", reject);
  });
}

function cleanUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    createdAt: row.created_at
  };
}

function todayDate() {
  return new Date().toISOString().slice(0, 10);
}

function validateText(value, field, { min = 1, max = 120 } = {}) {
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} is required`);
  }
  const text = value.trim();
  if (text.length < min) {
    throw new HttpError(400, `${field} must be at least ${min} character${min === 1 ? "" : "s"}`);
  }
  if (text.length > max) {
    throw new HttpError(400, `${field} must be ${max} characters or fewer`);
  }
  return text;
}

function validateOptionalText(value, field, max = 500) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new HttpError(400, `${field} must be text`);
  }
  const text = value.trim();
  if (text.length > max) {
    throw new HttpError(400, `${field} must be ${max} characters or fewer`);
  }
  return text;
}

function validateEmail(value) {
  const email = validateText(value, "Email", { min: 5, max: 160 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Email is not valid");
  }
  return email;
}

function validatePassword(value) {
  const password = validateText(value, "Password", { min: 8, max: 128 });
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new HttpError(400, "Password must include letters and numbers");
  }
  return password;
}

function validateRole(value, fallback = "Member") {
  if (value === undefined || value === null || value === "") return fallback;
  if (value !== "Admin" && value !== "Member") {
    throw new HttpError(400, "Role must be Admin or Member");
  }
  return value;
}

function validateDate(value, field) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(400, `${field} must use YYYY-MM-DD`);
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, `${field} is not a real date`);
  }
  return value;
}

function validateChoice(value, field, choices, fallback = undefined) {
  const selected = value === undefined || value === null || value === "" ? fallback : value;
  if (!choices.includes(selected)) {
    throw new HttpError(400, `${field} must be one of: ${choices.join(", ")}`);
  }
  return selected;
}

function validateId(value, field) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) {
    throw new HttpError(400, `${field} must be a positive number`);
  }
  return id;
}

function uniqueIds(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map((value) => validateId(value, "Member id")))];
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.pbkdf2Sync(password, salt, 120_000, 32, "sha256").toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = crypto.pbkdf2Sync(password, salt, 120_000, 32, "sha256").toString("hex");
  return crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  run("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)", token, userId, expiresAt);
  return { token, expiresAt };
}

function getBearerToken(req) {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return null;
  return header.slice(7).trim();
}

function requireAuth(req) {
  const token = getBearerToken(req);
  if (!token) {
    throw new HttpError(401, "Authentication required");
  }

  const row = one(
    `SELECT users.*
       FROM sessions
       JOIN users ON users.id = sessions.user_id
      WHERE sessions.token = ? AND sessions.expires_at > ?`,
    token,
    Date.now()
  );

  if (!row) {
    throw new HttpError(401, "Session expired or invalid");
  }

  return cleanUser(row);
}

function requireAdmin(user) {
  if (user.role !== "Admin") {
    throw new HttpError(403, "Admin access required");
  }
}

function getUserById(userId) {
  return one("SELECT * FROM users WHERE id = ?", userId);
}

function getProject(projectId) {
  return one("SELECT * FROM projects WHERE id = ?", projectId);
}

function isProjectMember(projectId, userId) {
  const row = one(
    "SELECT 1 AS ok FROM project_members WHERE project_id = ? AND user_id = ?",
    projectId,
    userId
  );
  return Boolean(row);
}

function assertProjectVisible(projectId, user) {
  const project = getProject(projectId);
  if (!project) {
    throw new HttpError(404, "Project not found");
  }
  if (user.role !== "Admin" && !isProjectMember(projectId, user.id)) {
    throw new HttpError(403, "You do not have access to this project");
  }
  return project;
}

function getTask(taskId) {
  return one(
    `SELECT tasks.*, projects.name AS project_name, assignee.name AS assignee_name, assignee.email AS assignee_email
       FROM tasks
       JOIN projects ON projects.id = tasks.project_id
       LEFT JOIN users AS assignee ON assignee.id = tasks.assigned_to
      WHERE tasks.id = ?`,
    taskId
  );
}

function assertTaskVisible(taskId, user) {
  const task = getTask(taskId);
  if (!task) {
    throw new HttpError(404, "Task not found");
  }
  assertProjectVisible(task.project_id, user);
  return task;
}

function serializeProject(row) {
  const members = many(
    `SELECT users.id, users.name, users.email, users.role, project_members.joined_at
       FROM project_members
       JOIN users ON users.id = project_members.user_id
      WHERE project_members.project_id = ?
      ORDER BY users.name COLLATE NOCASE`,
    row.id
  ).map((member) => ({
    id: member.id,
    name: member.name,
    email: member.email,
    role: member.role,
    joinedAt: member.joined_at
  }));

  const stats = one(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
       SUM(CASE WHEN status != 'done' AND due_date IS NOT NULL AND due_date < ? THEN 1 ELSE 0 END) AS overdue
     FROM tasks
     WHERE project_id = ?`,
    todayDate(),
    row.id
  );

  return {
    id: row.id,
    name: row.name,
    description: row.description,
    dueDate: row.due_date,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    members,
    stats: {
      total: stats.total || 0,
      done: stats.done || 0,
      overdue: stats.overdue || 0
    }
  };
}

function serializeTask(row) {
  const overdue = row.status !== "done" && row.due_date && row.due_date < todayDate();
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name,
    title: row.title,
    description: row.description,
    assignedTo: row.assigned_to,
    assigneeName: row.assignee_name,
    assigneeEmail: row.assignee_email,
    status: row.status,
    priority: row.priority,
    dueDate: row.due_date,
    overdue: Boolean(overdue),
    createdBy: row.created_by,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function listVisibleProjects(user) {
  const rows = user.role === "Admin"
    ? many("SELECT * FROM projects ORDER BY updated_at DESC, id DESC")
    : many(
      `SELECT projects.*
         FROM projects
         JOIN project_members ON project_members.project_id = projects.id
        WHERE project_members.user_id = ?
        ORDER BY projects.updated_at DESC, projects.id DESC`,
      user.id
    );

  return rows.map(serializeProject);
}

function createUser({ name, email, password, role }) {
  try {
    const result = run(
      "INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)",
      name,
      email,
      hashPassword(password),
      role
    );
    return cleanUser(getUserById(Number(result.lastInsertRowid)));
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) {
      throw new HttpError(409, "An account with that email already exists");
    }
    throw error;
  }
}

async function signup(req, res) {
  const body = await parseBody(req);
  const name = validateText(body.name, "Name", { min: 2, max: 80 });
  const email = validateEmail(body.email);
  const password = validatePassword(body.password);
  const userCount = one("SELECT COUNT(*) AS count FROM users").count;
  const role = userCount === 0 ? "Admin" : "Member";
  const user = createUser({ name, email, password, role });
  const session = createSession(user.id);
  sendJson(res, 201, { user, ...session });
}

async function login(req, res) {
  const body = await parseBody(req);
  const email = validateEmail(body.email);
  const password = validateText(body.password, "Password", { min: 1, max: 128 });
  const row = one("SELECT * FROM users WHERE email = ?", email);

  if (!row || !verifyPassword(password, row.password_hash)) {
    throw new HttpError(401, "Email or password is incorrect");
  }

  const user = cleanUser(row);
  const session = createSession(user.id);
  sendJson(res, 200, { user, ...session });
}

function logout(req, res) {
  const token = getBearerToken(req);
  if (token) {
    run("DELETE FROM sessions WHERE token = ?", token);
  }
  noContent(res);
}

function listUsers(req, res, user) {
  const rows = user.role === "Admin"
    ? many("SELECT * FROM users ORDER BY role, name COLLATE NOCASE")
    : many(
      `SELECT DISTINCT users.*
         FROM users
         JOIN project_members AS their_membership ON their_membership.user_id = users.id
         JOIN project_members AS my_membership ON my_membership.project_id = their_membership.project_id
        WHERE my_membership.user_id = ?
        ORDER BY users.name COLLATE NOCASE`,
      user.id
    );

  sendJson(res, 200, { users: rows.map(cleanUser) });
}

async function createTeamUser(req, res, user) {
  requireAdmin(user);
  const body = await parseBody(req);
  const name = validateText(body.name, "Name", { min: 2, max: 80 });
  const email = validateEmail(body.email);
  const password = validatePassword(body.password);
  const role = validateRole(body.role, "Member");
  const created = createUser({ name, email, password, role });
  sendJson(res, 201, { user: created });
}

async function updateUser(req, res, user, userId) {
  requireAdmin(user);
  const target = getUserById(userId);
  if (!target) {
    throw new HttpError(404, "User not found");
  }

  const body = await parseBody(req);
  const name = body.name === undefined ? target.name : validateText(body.name, "Name", { min: 2, max: 80 });
  const role = body.role === undefined ? target.role : validateRole(body.role, target.role);

  if (target.id === user.id && role !== "Admin") {
    const adminCount = one("SELECT COUNT(*) AS count FROM users WHERE role = 'Admin'").count;
    if (adminCount <= 1) {
      throw new HttpError(400, "At least one Admin account is required");
    }
  }

  run("UPDATE users SET name = ?, role = ? WHERE id = ?", name, role, userId);
  sendJson(res, 200, { user: cleanUser(getUserById(userId)) });
}

async function createProject(req, res, user) {
  requireAdmin(user);
  const body = await parseBody(req);
  const name = validateText(body.name, "Project name", { min: 2, max: 120 });
  const description = validateOptionalText(body.description, "Description", 500);
  const dueDate = validateDate(body.dueDate, "Due date");
  const memberIds = uniqueIds(body.memberIds);
  const allMemberIds = [...new Set([user.id, ...memberIds])];

  for (const memberId of allMemberIds) {
    if (!getUserById(memberId)) {
      throw new HttpError(400, `User ${memberId} does not exist`);
    }
  }

  const project = transaction(() => {
    const result = run(
      "INSERT INTO projects (name, description, due_date, created_by) VALUES (?, ?, ?, ?)",
      name,
      description,
      dueDate,
      user.id
    );
    const projectId = Number(result.lastInsertRowid);
    for (const memberId of allMemberIds) {
      run("INSERT OR IGNORE INTO project_members (project_id, user_id) VALUES (?, ?)", projectId, memberId);
    }
    return getProject(projectId);
  });

  sendJson(res, 201, { project: serializeProject(project) });
}

function listProjects(req, res, user) {
  sendJson(res, 200, { projects: listVisibleProjects(user) });
}

function getProjectById(req, res, user, projectId) {
  const project = assertProjectVisible(projectId, user);
  sendJson(res, 200, { project: serializeProject(project) });
}

async function updateProject(req, res, user, projectId) {
  requireAdmin(user);
  const project = assertProjectVisible(projectId, user);
  const body = await parseBody(req);
  const name = body.name === undefined ? project.name : validateText(body.name, "Project name", { min: 2, max: 120 });
  const description = body.description === undefined
    ? project.description
    : validateOptionalText(body.description, "Description", 500);
  const dueDate = body.dueDate === undefined ? project.due_date : validateDate(body.dueDate, "Due date");

  run(
    "UPDATE projects SET name = ?, description = ?, due_date = ?, updated_at = datetime('now') WHERE id = ?",
    name,
    description,
    dueDate,
    projectId
  );
  sendJson(res, 200, { project: serializeProject(getProject(projectId)) });
}

function deleteProject(req, res, user, projectId) {
  requireAdmin(user);
  assertProjectVisible(projectId, user);
  run("DELETE FROM projects WHERE id = ?", projectId);
  noContent(res);
}

async function addProjectMember(req, res, user, projectId) {
  requireAdmin(user);
  assertProjectVisible(projectId, user);
  const body = await parseBody(req);
  const userId = validateId(body.userId, "User id");
  if (!getUserById(userId)) {
    throw new HttpError(404, "User not found");
  }
  run("INSERT OR IGNORE INTO project_members (project_id, user_id) VALUES (?, ?)", projectId, userId);
  sendJson(res, 200, { project: serializeProject(getProject(projectId)) });
}

function removeProjectMember(req, res, user, projectId, memberId) {
  requireAdmin(user);
  const project = assertProjectVisible(projectId, user);
  const assignedTasks = one(
    "SELECT COUNT(*) AS count FROM tasks WHERE project_id = ? AND assigned_to = ? AND status != 'done'",
    projectId,
    memberId
  ).count;

  if (assignedTasks > 0) {
    throw new HttpError(400, "Cannot remove a member with active assigned tasks");
  }

  if (memberId === project.created_by) {
    throw new HttpError(400, "Cannot remove the project creator");
  }

  run("DELETE FROM project_members WHERE project_id = ? AND user_id = ?", projectId, memberId);
  sendJson(res, 200, { project: serializeProject(getProject(projectId)) });
}

function buildTaskQuery(user, url) {
  const clauses = [];
  const params = [];

  if (user.role !== "Admin") {
    clauses.push(`EXISTS (
      SELECT 1 FROM project_members
       WHERE project_members.project_id = tasks.project_id
         AND project_members.user_id = ?
    )`);
    params.push(user.id);
  }

  const projectParam = url.searchParams.get("projectId");
  if (projectParam) {
    const projectId = validateId(projectParam, "Project id");
    assertProjectVisible(projectId, user);
    clauses.push("tasks.project_id = ?");
    params.push(projectId);
  }

  const assignedTo = url.searchParams.get("assignedTo");
  if (assignedTo) {
    if (assignedTo === "me") {
      clauses.push("tasks.assigned_to = ?");
      params.push(user.id);
    } else {
      clauses.push("tasks.assigned_to = ?");
      params.push(validateId(assignedTo, "Assignee id"));
    }
  }

  const status = url.searchParams.get("status");
  if (status) {
    clauses.push("tasks.status = ?");
    params.push(validateChoice(status, "Status", STATUS_VALUES));
  }

  return { clauses, params };
}

function listTasks(req, res, user, url) {
  const { clauses, params } = buildTaskQuery(user, url);
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = many(
    `SELECT tasks.*, projects.name AS project_name, assignee.name AS assignee_name, assignee.email AS assignee_email
       FROM tasks
       JOIN projects ON projects.id = tasks.project_id
       LEFT JOIN users AS assignee ON assignee.id = tasks.assigned_to
      ${where}
      ORDER BY
        CASE tasks.status
          WHEN 'todo' THEN 1
          WHEN 'in_progress' THEN 2
          WHEN 'review' THEN 3
          ELSE 4
        END,
        CASE tasks.priority
          WHEN 'high' THEN 1
          WHEN 'medium' THEN 2
          ELSE 3
        END,
        COALESCE(tasks.due_date, '9999-12-31'),
        tasks.updated_at DESC`,
    ...params
  );

  sendJson(res, 200, { tasks: rows.map(serializeTask) });
}

function ensureAssigneeInProject(projectId, assigneeId) {
  if (!getUserById(assigneeId)) {
    throw new HttpError(400, "Assignee does not exist");
  }
  if (!isProjectMember(projectId, assigneeId)) {
    throw new HttpError(400, "Assignee must be a project member");
  }
}

async function createTask(req, res, user) {
  requireAdmin(user);
  const body = await parseBody(req);
  const projectId = validateId(body.projectId, "Project id");
  assertProjectVisible(projectId, user);
  const title = validateText(body.title, "Task title", { min: 2, max: 140 });
  const description = validateOptionalText(body.description, "Description", 700);
  const assignedTo = validateId(body.assignedTo, "Assignee");
  const dueDate = validateDate(body.dueDate, "Due date");
  const status = validateChoice(body.status, "Status", STATUS_VALUES, "todo");
  const priority = validateChoice(body.priority, "Priority", PRIORITY_VALUES, "medium");
  ensureAssigneeInProject(projectId, assignedTo);

  const completedAt = status === "done" ? new Date().toISOString() : null;
  const result = run(
    `INSERT INTO tasks
       (project_id, title, description, assigned_to, due_date, status, priority, created_by, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    projectId,
    title,
    description,
    assignedTo,
    dueDate,
    status,
    priority,
    user.id,
    completedAt
  );
  run("UPDATE projects SET updated_at = datetime('now') WHERE id = ?", projectId);

  sendJson(res, 201, { task: serializeTask(getTask(Number(result.lastInsertRowid))) });
}

async function updateTask(req, res, user, taskId) {
  const task = assertTaskVisible(taskId, user);
  const body = await parseBody(req);

  if (user.role !== "Admin") {
    const keys = Object.keys(body);
    if (task.assigned_to !== user.id || keys.length !== 1 || keys[0] !== "status") {
      throw new HttpError(403, "Members can only update the status of their assigned tasks");
    }
  }

  const title = user.role === "Admin" && body.title !== undefined
    ? validateText(body.title, "Task title", { min: 2, max: 140 })
    : task.title;
  const description = user.role === "Admin" && body.description !== undefined
    ? validateOptionalText(body.description, "Description", 700)
    : task.description;
  const assignedTo = user.role === "Admin" && body.assignedTo !== undefined
    ? validateId(body.assignedTo, "Assignee")
    : task.assigned_to;
  const dueDate = user.role === "Admin" && body.dueDate !== undefined
    ? validateDate(body.dueDate, "Due date")
    : task.due_date;
  const status = body.status !== undefined
    ? validateChoice(body.status, "Status", STATUS_VALUES)
    : task.status;
  const priority = user.role === "Admin" && body.priority !== undefined
    ? validateChoice(body.priority, "Priority", PRIORITY_VALUES)
    : task.priority;

  if (assignedTo) {
    ensureAssigneeInProject(task.project_id, assignedTo);
  }

  const completedAt = status === "done"
    ? task.completed_at || new Date().toISOString()
    : null;

  run(
    `UPDATE tasks
        SET title = ?,
            description = ?,
            assigned_to = ?,
            due_date = ?,
            status = ?,
            priority = ?,
            completed_at = ?,
            updated_at = datetime('now')
      WHERE id = ?`,
    title,
    description,
    assignedTo,
    dueDate,
    status,
    priority,
    completedAt,
    taskId
  );
  run("UPDATE projects SET updated_at = datetime('now') WHERE id = ?", task.project_id);

  sendJson(res, 200, { task: serializeTask(getTask(taskId)) });
}

function deleteTask(req, res, user, taskId) {
  requireAdmin(user);
  const task = assertTaskVisible(taskId, user);
  run("DELETE FROM tasks WHERE id = ?", taskId);
  run("UPDATE projects SET updated_at = datetime('now') WHERE id = ?", task.project_id);
  noContent(res);
}

function dashboard(req, res, user) {
  const today = todayDate();
  const projectRows = user.role === "Admin"
    ? many("SELECT * FROM projects ORDER BY updated_at DESC LIMIT 6")
    : many(
      `SELECT projects.*
         FROM projects
         JOIN project_members ON project_members.project_id = projects.id
        WHERE project_members.user_id = ?
        ORDER BY projects.updated_at DESC
        LIMIT 6`,
      user.id
    );

  const taskScope = user.role === "Admin"
    ? { where: "", params: [] }
    : {
      where: "WHERE tasks.assigned_to = ?",
      params: [user.id]
    };

  const counts = one(
    `SELECT
       COUNT(*) AS tasks,
       SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
       SUM(CASE WHEN status != 'done' AND due_date IS NOT NULL AND due_date < ? THEN 1 ELSE 0 END) AS overdue
     FROM tasks
     ${taskScope.where}`,
    today,
    ...taskScope.params
  );

  const statusRows = many(
    `SELECT status, COUNT(*) AS count
       FROM tasks
       ${taskScope.where}
      GROUP BY status`,
    ...taskScope.params
  );

  const statusCounts = Object.fromEntries(STATUS_VALUES.map((status) => [status, 0]));
  for (const row of statusRows) {
    statusCounts[row.status] = row.count;
  }

  const overdueWhere = taskScope.where
    ? `${taskScope.where} AND tasks.status != 'done' AND tasks.due_date IS NOT NULL AND tasks.due_date < ?`
    : "WHERE tasks.status != 'done' AND tasks.due_date IS NOT NULL AND tasks.due_date < ?";
  const overdueParams = taskScope.where ? [...taskScope.params, today] : [today];

  const overdueTasks = many(
    `SELECT tasks.*, projects.name AS project_name, assignee.name AS assignee_name, assignee.email AS assignee_email
       FROM tasks
       JOIN projects ON projects.id = tasks.project_id
       LEFT JOIN users AS assignee ON assignee.id = tasks.assigned_to
      ${overdueWhere}
      ORDER BY tasks.due_date ASC
      LIMIT 8`,
    ...overdueParams
  ).map(serializeTask);

  const nextWhere = taskScope.where
    ? `${taskScope.where} AND tasks.status != 'done'`
    : "WHERE tasks.status != 'done'";
  const nextTasks = many(
    `SELECT tasks.*, projects.name AS project_name, assignee.name AS assignee_name, assignee.email AS assignee_email
       FROM tasks
       JOIN projects ON projects.id = tasks.project_id
       LEFT JOIN users AS assignee ON assignee.id = tasks.assigned_to
      ${nextWhere}
      ORDER BY COALESCE(tasks.due_date, '9999-12-31') ASC, tasks.updated_at DESC
      LIMIT 8`,
    ...taskScope.params
  ).map(serializeTask);

  const visibleProjectCount = user.role === "Admin"
    ? one("SELECT COUNT(*) AS count FROM projects").count
    : one("SELECT COUNT(*) AS count FROM project_members WHERE user_id = ?", user.id).count;
  const userCount = user.role === "Admin"
    ? one("SELECT COUNT(*) AS count FROM users").count
    : null;

  sendJson(res, 200, {
    counts: {
      projects: visibleProjectCount,
      users: userCount,
      tasks: counts.tasks || 0,
      done: counts.done || 0,
      overdue: counts.overdue || 0
    },
    statusCounts,
    projects: projectRows.map(serializeProject),
    overdueTasks,
    nextTasks
  });
}

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method || "GET";

  if (method === "POST" && pathname === "/api/auth/signup") return signup(req, res);
  if (method === "POST" && pathname === "/api/auth/login") return login(req, res);
  if (method === "GET" && pathname === "/api/health") {
    return sendJson(res, 200, { ok: true, service: "team-task-manager", timestamp: new Date().toISOString() });
  }

  const user = requireAuth(req);

  if (method === "POST" && pathname === "/api/auth/logout") return logout(req, res);
  if (method === "GET" && pathname === "/api/auth/me") return sendJson(res, 200, { user });
  if (method === "GET" && pathname === "/api/dashboard") return dashboard(req, res, user);

  if (pathname === "/api/users") {
    if (method === "GET") return listUsers(req, res, user);
    if (method === "POST") return createTeamUser(req, res, user);
  }

  const userMatch = pathname.match(/^\/api\/users\/(\d+)$/);
  if (userMatch && method === "PATCH") {
    return updateUser(req, res, user, validateId(userMatch[1], "User id"));
  }

  if (pathname === "/api/projects") {
    if (method === "GET") return listProjects(req, res, user);
    if (method === "POST") return createProject(req, res, user);
  }

  const projectMatch = pathname.match(/^\/api\/projects\/(\d+)$/);
  if (projectMatch) {
    const projectId = validateId(projectMatch[1], "Project id");
    if (method === "GET") return getProjectById(req, res, user, projectId);
    if (method === "PATCH") return updateProject(req, res, user, projectId);
    if (method === "DELETE") return deleteProject(req, res, user, projectId);
  }

  const memberMatch = pathname.match(/^\/api\/projects\/(\d+)\/members$/);
  if (memberMatch && method === "POST") {
    return addProjectMember(req, res, user, validateId(memberMatch[1], "Project id"));
  }

  const memberDeleteMatch = pathname.match(/^\/api\/projects\/(\d+)\/members\/(\d+)$/);
  if (memberDeleteMatch && method === "DELETE") {
    return removeProjectMember(
      req,
      res,
      user,
      validateId(memberDeleteMatch[1], "Project id"),
      validateId(memberDeleteMatch[2], "Member id")
    );
  }

  if (pathname === "/api/tasks") {
    if (method === "GET") return listTasks(req, res, user, url);
    if (method === "POST") return createTask(req, res, user);
  }

  const taskMatch = pathname.match(/^\/api\/tasks\/(\d+)$/);
  if (taskMatch) {
    const taskId = validateId(taskMatch[1], "Task id");
    if (method === "PATCH") return updateTask(req, res, user, taskId);
    if (method === "DELETE") return deleteTask(req, res, user, taskId);
  }

  throw new HttpError(404, "API route not found");
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon"
};

async function serveStatic(req, res, url) {
  const requestedPath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const normalized = normalize(requestedPath).replace(/^(\.\.[/\\])+/, "");
  let filePath = join(PUBLIC_DIR, normalized);
  const rel = relative(PUBLIC_DIR, filePath);

  if (rel.startsWith("..") || rel === "" || rel.includes("..\\")) {
    throw new HttpError(403, "Forbidden");
  }

  if (!existsSync(filePath)) {
    filePath = join(PUBLIC_DIR, "index.html");
  }

  const fileStat = await stat(filePath);
  if (!fileStat.isFile()) {
    throw new HttpError(404, "File not found");
  }

  const type = mimeTypes[extname(filePath)] || "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": fileStat.size,
    "Cache-Control": "no-store"
  });
  createReadStream(filePath).pipe(res);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS"
      });
      res.end();
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      await handleApi(req, res, url);
      return;
    }

    await serveStatic(req, res, url);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError ? error.message : "Unexpected server error";
    if (status >= 500) {
      console.error(error);
    }
    sendJson(res, status, { error: message, details: error.details });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Team Task Manager listening on http://localhost:${PORT}`);
  console.log(`SQLite database: ${DB_PATH}`);
});
