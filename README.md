# Team Task Manager

Full-stack assignment app for project/team management, task assignment, progress tracking, authentication, RBAC, REST APIs, and SQLite persistence.

## Stack

- Node.js 24
- Built-in `node:http` REST server
- Built-in `node:sqlite` SQL database
- Vanilla HTML/CSS/JS SPA served by the same app
- Railway-ready `railway.json`

## Local Run

```bash
node server.js
```

Open `http://localhost:3000`.

The first signup becomes `Admin`. Later public signups become `Member`. Admins can also create teammates from the Team panel.

## Roles

- `Admin`: manage users, create projects, manage project members, create/update/delete tasks, view all dashboards.
- `Member`: view projects they belong to, view tasks for those projects, update status for tasks assigned to them.

## REST API

Authentication:

- `POST /api/auth/signup`
- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/me`

Dashboard:

- `GET /api/dashboard`

Users:

- `GET /api/users`
- `POST /api/users` Admin only
- `PATCH /api/users/:id` Admin only

Projects:

- `GET /api/projects`
- `POST /api/projects` Admin only
- `GET /api/projects/:id`
- `PATCH /api/projects/:id` Admin only
- `DELETE /api/projects/:id` Admin only
- `POST /api/projects/:id/members` Admin only
- `DELETE /api/projects/:id/members/:userId` Admin only

Tasks:

- `GET /api/tasks`
- `POST /api/tasks` Admin only
- `PATCH /api/tasks/:id` Admins can update task fields; Members can update status only for assigned tasks
- `DELETE /api/tasks/:id` Admin only

Authenticated routes use:

```http
Authorization: Bearer <token>
```

## Railway Deployment

1. Push this folder to a GitHub repository.
2. Create a new Railway project from that repository.
3. Railway will use `railway.json` and run:

```bash
node server.js
```

4. For persistent production data, add a Railway volume mounted at:

```text
/app/data
```

The app reads `PORT` from Railway automatically.
