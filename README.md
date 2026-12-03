<div align="center">

# ⚡ CodeSangh · DevSync
### A real-time collaborative cloud IDE for teams that build together.

**Code • Collaborate • Execute • Debug • Communicate • Ship**

[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node.js-22%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Socket.IO](https://img.shields.io/badge/Socket.IO-Realtime-black?logo=socketdotio)](https://socket.io/)

</div>

---

## 📌 Table of Contents

- [🌟 Overview](#-overview)
- [🎯 Problem Statement](#-problem-statement)
- [💡 What CodeSangh Solves](#-what-codesangh-solves)
- [✨ Features](#-features)
- [🔄 End-to-End Workflow](#-end-to-end-workflow)
- [🏗️ System Architecture](#️-system-architecture)
- [🧰 Technology Stack](#-technology-stack)
- [🗂️ Repository Structure](#️-repository-structure)
- [⚙️ Local Setup](#️-local-setup)
- [🔐 Environment Variables](#-environment-variables)
- [▶️ Run the Application](#️-run-the-application)
- [🧪 Tests and Build](#-tests-and-build)
- [🔌 API and Realtime Overview](#-api-and-realtime-overview)
- [🛡️ Security and Execution Notes](#️-security-and-execution-notes)
- [🧩 Feature Availability Notes](#-feature-availability-notes)
- [🧯 Troubleshooting](#-troubleshooting)
- [🚀 Production Deployment](#-production-deployment)

---

## 🌟 Overview

**CodeSangh (the application currently branded as DevSync in the UI and source code)** is a browser-based collaborative development environment. It brings the core parts of a team's development loop into one workspace: project and file management, a multi-language code editor, code execution, collaboration, debugging, version control, development environments, an AI assistant, and voice communication.

Instead of asking developers to coordinate across separate editors, terminals, chat applications, and local setups, CodeSangh aims to give collaborators a shared place to work on the same project.

> 🧭 **Project positioning:** The Innodev problem statement describes *DevSync — The Unity of Olympus* as a real-time collaborative cloud IDE. The repository's visible product branding is **DevSync**; this README uses **CodeSangh / DevSync** to connect the project name supplied for this repository with the implementation's in-app name.

## 🎯 Problem Statement

Modern software projects are rarely built by one developer working in isolation. Teams work across locations, contribute to shared codebases, and need to coordinate edits while keeping their development environments consistent.

A fragmented workflow creates several problems:

| Challenge | Why it matters |
|---|---|
| Separate development environments | Different runtime versions and dependencies can cause inconsistent results. |
| Sharing code and project files manually | Passing files or patches around slows down collaboration and can introduce conflicts. |
| No shared view of ongoing work | Team members may not know who is editing a file or what has changed. |
| Switching between tools | Editing, running, debugging, terminal work, Git, and communication happen in disconnected places. |
| Difficult remote debugging | Reproducing an issue and inspecting the same execution state can be cumbersome. |
| Unstructured collaboration | Teams need project membership and clear viewer/editor access. |

The Innodev brief therefore asks for a **real-time collaborative cloud IDE** that supports shared editing, project management, code execution, and real-time collaboration, with higher-level capabilities for teams to code, debug, communicate, and manage their workflow together.

## 💡 What CodeSangh Solves

CodeSangh consolidates the development lifecycle into a single browser workspace:

1. **One project space:** create a project, organise files and folders, and return to saved work later.
2. **One shared editor:** collaborate on the same source file, with shared document state and collaborator presence.
3. **One execution flow:** run supported languages and inspect output and execution history.
4. **One debugging surface:** work with breakpoints and debugging controls instead of leaving the workspace.
5. **One team workspace:** invite collaborators and apply project roles such as editor and viewer.
6. **One developer toolkit:** access terminal, Git, environment configuration, Gemini-powered assistance, and voice signalling from the project workspace.

The goal is not simply to put a text editor in a browser. It is to reduce the coordination overhead between writing code, understanding failures, sharing context, and completing a project as a team.

## ✨ Features

### 1. 🌐 Landing Page and Authentication

- Product landing page with an overview of the development workflow.
- Registration and login views.
- JWT-based access authentication.
- Refresh-token session handling through an HTTP-only cookie.
- Account and user settings surfaces.

### 2. 📊 Dashboard and Project Management

- View projects associated with the signed-in user.
- Create and manage coding projects.
- Associate each project with its owner in PostgreSQL.
- Load a project workspace from its project identifier.
- Project membership and role-aware access checks.

### 3. 🗃️ Workspace, File Tree, and Permissions

- Load the project's file and folder tree.
- Create files and folders and organise project content.
- Store file names, parent relationships, language, content, and Yjs document state.
- Select a programming language for a file.
- Collaborator roles are represented as **Editor** and **Viewer** in the application model.
- Workspace access is checked by the backend before project/file operations.

### 4. 🧑‍💻 Monaco Code Editor

- Browser-based editor powered by Monaco Editor.
- Syntax-aware editing for supported languages.
- File selection through the workspace explorer.
- Language selection per file, rather than forcing the entire project to use one language.
- Integrated panels for execution, debugging, terminal, Git, environment, AI, and voice features.

### 5. 🤝 Real-Time Collaboration

- Socket.IO connection for authenticated realtime communication.
- Project rooms and file rooms.
- Presence updates for active project participants.
- Yjs shared document state for concurrent editing.
- Awareness updates for collaborator state such as active file/cursor information where surfaced by the client.
- Persisted file content and Yjs state, with server-side document coordination and flush/cleanup logic.
- Collaborator invitation and management flows.

### 6. ▶️ Code Execution and History

- Run supported source files from the workspace.
- Submit standard input where supported by the execution flow.
- Display execution status, standard output, standard error, and compile output.
- Save immutable execution snapshots in the database.
- Keep execution history associated with the project and file.
- Prefer a configured, ready project environment; otherwise use the configured Judge0-compatible execution service.

### 7. 🐞 Debugging

- Debug workspace controls and debug session lifecycle.
- Breakpoint storage and management.
- Debug controls such as continue, step, pause, stack trace, scopes, variables, evaluate, restart, and terminate are represented in the backend debug runtime.
- Docker-backed runtime and Debug Adapter Protocol (DAP) integration are used by the debugging service.

### 8. ⌨️ Integrated Terminal

- Terminal panel based on xterm.js.
- Socket-based terminal/PTY event handlers are present in the server.
- Project terminal sessions are associated with the workspace and are cleaned up when a participant leaves.
- The client also contains a virtual-shell/fallback path for cases where the live terminal service is unavailable.

### 9. 🌿 Git Source Control

- Git repository configuration and remote management.
- Repository clone/initialisation and status functionality in the server service layer.
- Git credential encryption support through an AES-256-GCM key.
- Git panel for source-control interaction.
- Stage, commit, push, and related actions depend on the matching backend Git operations and configured remote credentials.

### 10. 🧱 Environment Builder

- Project-specific runtime and version configuration.
- Dependency and environment configuration storage.
- Setup and run command configuration.
- Environment build status and build logs.
- Docker-based project containers with configurable CPU, memory, PID, and idle limits.
- Execution can use a ready project environment when configured.

### 11. 🤖 AI Assistant — Google Gemini

- AI assistant panel integrated into the workspace.
- Ask-style assistance and code-related help.
- Context can include the active file, selected lines, live Yjs content, and recent execution errors.
- Gemini responses are streamed by the backend using Server-Sent Events (SSE).
- AI conversations are associated with the project/user.
- AI-assisted code suggestions and apply flows are represented in the client.

### 12. 🎙️ Voice Collaboration

- WebRTC peer-to-peer audio communication flow.
- Socket.IO signalling for offer, answer, and ICE candidate exchange.
- Project voice-room participant state and mute state.
- STUN configuration and optional TURN credentials generated by the backend.
- A working TURN relay requires an actual TURN server and matching secret/configuration.

### 13. 🧹 Save, Synchronise, and Leave

- Save project and file state through backend persistence.
- Coordinate Yjs document updates and persistence.
- Flush live documents during graceful server shutdown.
- On leaving a workspace, leave project/file rooms, remove presence/awareness state, and clean up associated debug, voice, and terminal sessions.
- Idle environment/session cleanup is handled by server-side jobs.

---

## 🔄 End-to-End Workflow

The following diagram follows the workflow supplied for this project, from opening the landing page through workspace cleanup.

```mermaid
flowchart TD
    A[Open CodeSangh Landing Page] --> B[Register / Login]
    B --> C[JWT Authentication]
    C --> D[Dashboard]
    D --> E[Create Project]
    E --> F[(PostgreSQL: Project + Owner)]
    F --> G[Open Workspace]
    G --> H[Load Project + File Tree + Permissions]
    H --> I[Create Files / Folders]
    I --> J[Select Programming Language]
    J --> K[Monaco Code Editor]
    K --> L[Invite Collaborators]
    L --> M[Socket.IO Project + File Rooms]
    M --> N[Yjs Real-Time Editing]
    N --> O[Persist Content + Yjs State]
    O --> P{Choose Workspace Tool}
    P --> Q[Run Code]
    Q --> R[Docker Environment / Judge0]
    R --> S[Execution Result + History]
    P --> T[Debug Code]
    T --> U[Docker + DAP Adapter + Debugger]
    U --> V[Breakpoints + Variables + Call Stack]
    P --> W[Integrated Terminal]
    W --> X[Virtual Shell / Container PTY]
    P --> Y[Git Source Control]
    Y --> Z[Status / Stage / Commit / Push]
    P --> AA[Environment Builder]
    AA --> AB[Custom Docker Image]
    P --> AC[AI Assistant - Gemini]
    AC --> AD[AI Suggestions / Code Apply]
    P --> AE[WebRTC Voice]
    AE --> AF[Offer / Answer / ICE / Audio]
    S --> AG[Save, Synchronize and Complete Project]
    V --> AG
    X --> AG
    Z --> AG
    AB --> AG
    AD --> AG
    AF --> AG
    AG --> AH[Leave Workspace / Cleanup]
```

### Workflow explained

| Stage | What happens |
|---|---|
| **1. Entry** | A developer opens the landing page and registers or logs in. |
| **2. Identity** | The backend authenticates the user and issues/validates JWT access credentials; refresh sessions are maintained separately. |
| **3. Project creation** | The dashboard lets the user create a project. The project record is stored with its owner in PostgreSQL. |
| **4. Workspace loading** | The client loads the project, file tree, membership, and permissions before opening the editor. |
| **5. Editing** | The developer creates files/folders, chooses a language, and edits source code in Monaco. |
| **6. Collaboration** | Invited collaborators join authenticated Socket.IO project/file rooms. Yjs synchronises concurrent document changes. |
| **7. Persistence** | File content and Yjs state are persisted so the workspace can be restored. |
| **8. Developer tools** | The user can run code, debug, use the terminal, manage Git, configure an environment, ask Gemini for help, or communicate through WebRTC voice. |
| **9. Completion** | Project/document state is saved and synchronised. Leaving the workspace triggers room and session cleanup. |

---

## 🏗️ System Architecture

CodeSangh uses a **React single-page client**, an **Express API and Socket.IO server**, and **PostgreSQL accessed through Prisma**. External/runtime services support code execution, isolated environments, AI, and voice connectivity.

```mermaid
flowchart TB
    U[Developer Browser]
    subgraph FE[Frontend - React + TypeScript + Vite]
      UI[Landing Page / Auth / Dashboard]
      WS[Workspace UI]
      MON[Monaco Editor + File Explorer]
      PANELS[Run / Debug / Terminal / Git / Environment / AI / Voice Panels]
      YCLIENT[Yjs + Socket.IO Client]
      UI --> WS
      WS --> MON
      WS --> PANELS
      MON --> YCLIENT
    end
    subgraph BE[Backend - Node.js + Express]
      REST[REST API /api/v1]
      AUTH[JWT Auth + Access Middleware]
      DOMAIN[Controllers / Validators / Repositories]
      SOCKET[Socket.IO Server]
      YSERVER[Yjs Document Manager]
      SERVICES[Execution / Debug / Git / Environment / AI / Voice Services]
      REST --> AUTH --> DOMAIN
      SOCKET --> AUTH
      SOCKET --> YSERVER
      DOMAIN --> SERVICES
    end
    DB[(PostgreSQL)]
    PRISMA[Prisma ORM + Migrations]
    DOCKER[Docker Runtime / Project Containers]
    JUDGE[Judge0-compatible API]
    GEMINI[Google Gemini API]
    RTC[STUN / TURN Infrastructure]
    GIT[Git Remote Provider]
    U --> FE
    YCLIENT <--> SOCKET
    FE <--> REST
    DOMAIN <--> PRISMA <--> DB
    SERVICES --> DOCKER
    SERVICES --> JUDGE
    SERVICES --> GEMINI
    SERVICES --> RTC
    SERVICES --> GIT
```

### Architecture responsibilities

| Layer | Responsibility |
|---|---|
| **Frontend** | Renders the landing page, authentication, dashboard, workspace, editor, and tool panels. TanStack Query manages server state and API requests. |
| **REST API** | Handles authentication, users, projects, file tree operations, execution, and other request/response operations under `/api/v1`. |
| **Authentication and access control** | Validates access tokens and checks project membership/roles before protected operations. |
| **Socket.IO** | Handles realtime project/file rooms, presence, Yjs updates, and signalling/events for terminal, debugging, and voice modules. |
| **Yjs manager** | Loads, coordinates, encodes, synchronises, and persists collaborative document state. |
| **Service layer** | Encapsulates execution, container, debugging, Git, environment, AI, and voice workflows. |
| **Prisma + PostgreSQL** | Stores users, sessions, projects, memberships, file nodes, executions, environments, debug state, Git metadata, and AI conversations. |
| **External/runtime integrations** | Docker provides isolated project runtimes; Judge0-compatible execution is an alternative; Gemini powers AI; STUN/TURN assists WebRTC connectivity; Git remotes provide repository synchronisation. |

### Important data entities

The Prisma schema includes (among others):

- `User` and `Session` — accounts and refresh-token sessions.
- `Project` and `ProjectMember` — project ownership and membership roles.
- `FileNode` — file/folder hierarchy, language, content, and Yjs state.
- `Execution` — immutable code execution snapshots and output metadata.
- `ProjectEnvironment` — runtime, dependencies, commands, build state, and execution mode.
- `DebugSession` and `DebugBreakpoint` — debugging state and breakpoints.
- `GitRepo`, Git credentials, and commit metadata — project source-control configuration.
- AI conversation/message records — project-scoped assistant history.

---

## 🧰 Technology Stack

| Area | Technologies | Usage |
|---|---|---|
| Frontend framework | **React 19**, **TypeScript** | Component-driven user interface and typed client code. |
| Build/dev server | **Vite 8** | Fast local development server and production bundling. |
| Styling | **Tailwind CSS 4**, custom CSS | Responsive workspace styling and UI design. |
| Routing | **React Router 7** | Landing, authentication, dashboard, and project routes. |
| Server-state management | **TanStack Query 5** | API data fetching, caching, and invalidation. |
| Code editor | **Monaco Editor** | Browser-based source-code editing. |
| Realtime collaboration | **Socket.IO 4**, **Yjs**, `y-protocols`, `y-monaco` | Authenticated realtime transport and collaborative document synchronisation. |
| Terminal | **xterm.js 6**, `@xterm/addon-fit` | Terminal user interface in the browser. |
| Backend runtime | **Node.js 22+**, **Express 5** | REST API and application services. |
| Database | **PostgreSQL 16+** | Persistent relational application data. |
| ORM/migrations | **Prisma 6** | Database access, schema generation, and migrations. |
| Authentication | **JWT**, **bcryptjs**, HTTP-only cookies | Access authentication, password hashing, and refresh sessions. |
| Validation/security | **Zod**, **Helmet**, **CORS**, **express-rate-limit** | Request validation, security headers, cross-origin configuration, and rate limiting. |
| Code execution | **Judge0-compatible API**, **Docker**, `dockerode` | Remote sandbox execution and isolated project containers. |
| Debugging | **Debug Adapter Protocol (DAP)** + Docker runtime | Debug sessions, breakpoints, variables, and call-stack operations. |
| Version control | **isomorphic-git** | Git repository and remote operations. |
| AI | **Google Gemini API**, `@google/genai` | Context-aware assistant responses and code help. |
| Voice | **WebRTC**, STUN/TURN, Socket.IO signalling | Peer audio and connection negotiation. |
| Testing | **Node test runner**, **Supertest**, **Testcontainers**, **tsx**, **Testing Library**, **jsdom** | Backend API/service tests and frontend unit/integration tests. |

---

## 🗂️ Repository Structure

```text
codeSangh-main/
├── client/                         # React + TypeScript frontend
│   ├── public/                     # Static assets
│   ├── src/
│   │   ├── api/                    # Typed API clients
│   │   ├── components/             # Landing, auth, dashboard, workspace UI
│   │   │   ├── ui/                 # Shared UI primitives
│   │   │   └── workspace/          # AI, debug, Git, terminal, voice, environment panels
│   │   ├── config/                 # Environment and feature flags
│   │   ├── hooks/                  # Projects, permissions, execution, collaboration hooks
│   │   ├── integration/            # Frontend integration tests
│   │   ├── realtime/               # Socket client, Yjs, peer/document coordination
│   │   ├── routes/                 # Route guards
│   │   ├── state/                  # Auth and UI state
│   │   ├── utils/                  # File tree, permissions, editor helpers
│   │   ├── App.tsx
│   │   └── main.tsx
│   ├── .env.example
│   ├── package.json
│   └── vite.config.ts
├── server/                         # Node.js + Express backend
│   ├── prisma/                     # Prisma schema and SQL migrations
│   ├── src/
│   │   ├── config/                 # Environment, Prisma, Docker configuration
│   │   ├── constants/              # Languages, runtimes, limits
│   │   ├── controllers/            # HTTP controllers
│   │   ├── jobs/                   # Cleanup jobs
│   │   ├── middleware/             # Auth, access, validation, errors, rate limits
│   │   ├── repositories/           # Database access layer
│   │   ├── routes/                 # API route registration
│   │   ├── services/               # AI, execution, Git, debug, voice, environment
│   │   ├── sockets/                # Socket.IO, Yjs, terminal, debug, voice handlers
│   │   ├── validators/              # Zod request schemas
│   │   ├── app.js
│   │   └── server.js
│   ├── storage/                    # Local workspace/environment storage
│   ├── tests/                      # Backend tests
│   ├── .env.example
│   └── package.json
├── docs/                           # Acceptance matrix and project docs
├── .github/workflows/ci.yml        # CI workflow
└── DEPLOYMENT.md                   # Production deployment notes
```

---

## ⚙️ Local Setup

### Prerequisites

Install the following before starting:

| Requirement | Recommended version | Why it is needed |
|---|---:|---|
| Node.js | **22 or later** | Runs both client tooling and the backend. |
| npm | Comes with Node.js | Installs project dependencies. |
| PostgreSQL | **16 or later** | Stores users, projects, files, and workspace metadata. |
| Git | Recent version | Required for source-control features and repository operations. |
| Docker Desktop / Docker Engine | Current version (optional for basic setup) | Required for project containers, environment builds, container terminal, and Docker-backed debugging. |

> 💡 You can start the web client and API without configuring every optional integration. However, persistent project functionality requires a working PostgreSQL database. Docker, Gemini, Judge0, and TURN are needed for their corresponding live integrations.

### 1. Clone or extract the repository

```bash
git clone <YOUR_REPOSITORY_URL>
cd codeSangh-main
```

If you received the project as a ZIP, extract it and open a terminal in the extracted `codeSangh-main` directory.

### 2. Start PostgreSQL

You can use an existing local PostgreSQL installation or Docker. Example using Docker:

```bash
docker run --name codesangh-postgres \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=devsync \
  -p 5432:5432 \
  -d postgres:16-alpine
```

For PowerShell, the same command can be entered on one line:

```powershell
docker run --name codesangh-postgres -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=devsync -p 5432:5432 -d postgres:16-alpine
```

If the container already exists, start it with:

```bash
docker start codesangh-postgres
```

### 3. Configure the backend

```bash
cd server
```

Create a `.env` file by copying the example:

**Windows PowerShell**
```powershell
Copy-Item .env.example .env
```

**macOS / Linux**
```bash
cp .env.example .env
```

Set at least the following local values in `server/.env`:

```env
NODE_ENV=development
PORT=5000
CLIENT_ORIGIN=http://localhost:3000

DATABASE_URL=postgresql://postgres:postgres@localhost:5432/devsync?schema=public
DIRECT_URL=postgresql://postgres:postgres@localhost:5432/devsync?schema=public

JWT_ACCESS_SECRET=replace-this-with-a-long-random-development-secret
JWT_ACCESS_EXPIRES=15m
REFRESH_TOKEN_DAYS=7
BCRYPT_ROUNDS=12

# Optional integrations: leave blank until configured
JUDGE0_API_URL=https://judge0-ce.p.rapidapi.com
JUDGE0_API_KEY=
JUDGE0_API_HOST=judge0-ce.p.rapidapi.com
GIT_CRED_KEY=
GEMINI_API_KEY=
```

**Notes**
- `DATABASE_URL` is the Prisma runtime connection string.
- `DIRECT_URL` is used by Prisma for direct database connections/migrations. For local PostgreSQL, both can point to the same database.
- Use a long, unique `JWT_ACCESS_SECRET`; do not use the example value outside local development.
- `GIT_CRED_KEY` should be a base64-encoded 32-byte key before storing Git credentials. Generate one with Node.js:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

### 4. Install backend dependencies and initialise the database

From the `server/` directory:

```bash
npm install
npx prisma generate
npx prisma migrate deploy
```

For local schema development only, `npx prisma migrate dev` may be used when creating new migrations. For a clean checkout with committed migrations, `migrate deploy` applies the repository migrations.

### 5. Configure the frontend

Open a second terminal at the repository root:

```bash
cd client
```

Copy the frontend environment example:

**Windows PowerShell**
```powershell
Copy-Item .env.example .env
```

**macOS / Linux**
```bash
cp .env.example .env
```

The default local configuration should be:

```env
VITE_API_BASE_URL=/api/v1
VITE_SOCKET_URL=
VITE_DEV_PROXY_TARGET=http://localhost:5000
```

The Vite development server runs on port **3000** and proxies API and Socket.IO requests to the backend at `http://localhost:5000`.

Install frontend dependencies:

```bash
npm install
```

---

## 🔐 Environment Variables

### Backend — `server/.env`

| Variable | Required for | Description |
|---|---|---|
| `NODE_ENV` | Always | Runtime mode (`development`, `test`, or `production`). |
| `PORT` | Always | API port; defaults to `5000`. |
| `CLIENT_ORIGIN` | Local/deployment | Frontend origin allowed for credentialed requests and Socket.IO. |
| `DATABASE_URL` | Persistent data | PostgreSQL connection string used by Prisma. |
| `DIRECT_URL` | Migrations | Direct PostgreSQL connection used by Prisma migrations. |
| `JWT_ACCESS_SECRET` | Authentication | Secret used to sign/verify access JWTs. |
| `JWT_ACCESS_EXPIRES` | Authentication | Access-token expiry; defaults to `15m`. |
| `REFRESH_TOKEN_DAYS` | Authentication | Refresh-session lifetime in days. |
| `BCRYPT_ROUNDS` | Authentication | Password-hashing work factor. |
| `JUDGE0_API_URL` / `JUDGE0_API_KEY` | External code execution | Judge0-compatible execution endpoint and credentials. The service also recognises `ONLINECOMPILER_API_URL` and `ONLINECOMPILER_API_KEY`. |
| `JUDGE0_API_HOST` | RapidAPI Judge0 | API host header when using the RapidAPI endpoint. |
| `GIT_CRED_KEY` | Git credential storage | Base64-encoded 32-byte AES-256-GCM encryption key. |
| `DOCKER_SOCKET` | Docker features | Docker daemon socket; Windows uses the Docker named pipe automatically. |
| `WORKSPACE_DIR` | Container runtime | Local project workspace directory. |
| `GIT_DATA_DIR` | Git features | Local Git repository data directory. |
| `ENV_CONTAINER_CPUS` | Container runtime | CPU limit for project containers. |
| `ENV_CONTAINER_MEMORY_MB` | Container runtime | Memory limit in MB. |
| `ENV_CONTAINER_PIDS` | Container runtime | Process limit. |
| `ENV_IDLE_MINUTES` | Container cleanup | Idle timeout for project environments. |
| `ENV_BUILD_TIMEOUT_SEC` | Environment builder | Environment build timeout. |
| `GEMINI_API_KEY` | AI assistant | Server-side Google Gemini API key. Keep this secret on the backend. |
| `GEMINI_MODEL` | AI assistant | Gemini chat model; defaults are defined in server configuration. |
| `GEMINI_COMPLETION_MODEL` | AI completion | Model used for completion/suggestion tasks. |
| `STUN_URLS` | WebRTC | Comma-separated STUN server URLs. |
| `TURN_URL` | WebRTC relay | TURN server URL. A placeholder URL is not a working TURN service. |
| `TURN_SECRET` | TURN credentials | Shared secret used to generate time-limited TURN credentials. |
| `TURN_CREDENTIAL_TTL_SEC` | TURN credentials | TURN credential lifetime in seconds. |
| `VOICE_MAX_PARTICIPANTS` | Voice | Maximum participants configured for a voice room. |

### Frontend — `client/.env`

| Variable | Description |
|---|---|
| `VITE_API_BASE_URL` | API base path; local default is `/api/v1`. |
| `VITE_SOCKET_URL` | Optional explicit Socket.IO origin. Leave empty to use the Vite proxy/current origin. |
| `VITE_DEV_PROXY_TARGET` | Backend target for local `/api` and `/socket.io` proxying. |
| `GEMINI_API_KEY` / `APP_URL` | Present in the example metadata; Gemini credentials should be configured on the server, not exposed as a `VITE_` variable. |

Optional client feature flags can be set to `false` to hide/disable their corresponding surfaces:

```env
VITE_FEATURE_TERMINAL_SOCKET=true
VITE_FEATURE_DEBUG=true
VITE_FEATURE_GIT=true
VITE_FEATURE_ENVIRONMENT=true
VITE_FEATURE_VOICE=true
VITE_FEATURE_AI=true
```

---

## ▶️ Run the Application

Run the backend and frontend in **two separate terminals**.

### Terminal 1 — Backend API

```bash
cd server
npm run dev
```

Expected local API address:

- API: `http://localhost:5000`
- Health check: `http://localhost:5000/api/v1/health`

### Terminal 2 — Frontend

```bash
cd client
npm run dev
```

Open the application in your browser:

<div align="center">

### 🌐 [http://localhost:3000](http://localhost:3000)

</div>

### First-use checklist

1. Open the landing page.
2. Register a user account or log in.
3. Open the dashboard.
4. Create a project.
5. Open the project workspace.
6. Create a file and choose a language.
7. Write a small program and run it (requires a configured execution provider).
8. Invite another registered user to test project collaboration.
9. Try the workspace panels whose backing services have been configured.

---

## 🧪 Tests and Build

### Backend tests

```bash
cd server
npm test
```

### Frontend type-check

```bash
cd client
npm run lint
```

### Frontend tests

```bash
cd client
npm test
```

### Production frontend build

```bash
cd client
npm run build
```

The generated static frontend bundle is written to `client/dist/`.

### CI pipeline

The repository includes a GitHub Actions workflow that:

- Starts a PostgreSQL 16 service for backend CI.
- Installs backend dependencies, generates Prisma Client, and applies migrations.
- Runs backend unit/integration tests.
- Installs frontend dependencies, runs TypeScript checking and frontend tests, and builds the production bundle.

---

## 🔌 API and Realtime Overview

The backend mounts its REST API under **`/api/v1`**.

| Area | Route family / mechanism | Responsibility |
|---|---|---|
| Health | `/health` | API health check. |
| Authentication | `/auth/*` | Registration, login, refresh/logout flows. |
| Users | `/users/*` | User profile and account operations. |
| Languages | `/languages` | Supported language registry. |
| Projects | `/projects/*` | Project lifecycle, file tree/nodes, collaborators, execution, debugging, Git, AI, voice, and related workspace operations. |
| Environments | `/environments/*` | Project environment configuration/build operations. |
| Realtime | `/socket.io` | Authenticated project/file rooms, presence, Yjs document synchronisation, and realtime tool signalling/events. |

The API route modules are registered in `server/src/routes/index.js`; detailed route handlers, validation schemas, and service implementations are organised under `server/src/`.

---

## 🛡️ Security and Execution Notes

- Passwords are hashed with bcrypt; access authentication uses JWTs and refresh sessions are stored server-side.
- Socket.IO connections authenticate using the access token and project-room joins verify project membership.
- Project/file access is guarded by backend middleware and repository-level access checks.
- Request validation is implemented with Zod schemas; rate limiting is used for sensitive operations such as execution.
- Code execution is routed to a project container or a Judge0-compatible sandbox; the execution service explicitly avoids executing submitted code directly on the API host.
- Production container deployments should use resource limits and isolation. The deployment guide recommends non-root containers, no network access for untrusted workloads, dropped Linux capabilities, and appropriate sandboxing.
- Never commit `.env` files, API keys, database credentials, JWT secrets, Git tokens, or TURN secrets.
- A local development setup is not automatically a hardened multi-tenant production deployment. Review `DEPLOYMENT.md` before exposing the service publicly.

---

## 🧩 Feature Availability Notes

The repository contains client surfaces and backend modules for the workflow above, but some advanced tools depend on external infrastructure and should not be assumed to work merely because their UI is visible.

| Capability | What is present in the repository | What is needed for full live operation |
|---|---|---|
| Authentication and project CRUD | Client API integration, Express routes/controllers, Prisma models | PostgreSQL configured and migrations applied. |
| File tree and workspace | File APIs, repositories, workspace components | PostgreSQL configured. |
| Monaco editor | Client editor components and language configuration | Browser with supported runtime. |
| Realtime collaboration | Socket.IO server/client and Yjs document managers | Authenticated users, database persistence, and working Socket.IO connection. |
| Code execution | Execution pipeline, Judge0-compatible service, container runner | Valid Judge0 credentials or a running/configured Docker environment. |
| Debugging | Debug service, DAP command handling, breakpoints and debug UI | Docker runtime and supported language/debug adapter setup. |
| Terminal | xterm UI and server terminal socket handlers; client fallback path | Live PTY/container runtime for a real container shell. |
| Git | Git service and UI | Git remote, credentials, valid encryption key, and network access to remote. |
| Environment builder | Environment service and Docker configuration | Docker daemon and required base images/build access. |
| Gemini assistant | Gemini service, context builder, SSE response path | `GEMINI_API_KEY` set in `server/.env` and available model/API access. |
| WebRTC voice | Signalling handlers and ICE configuration generation | Browser microphone permission; STUN connectivity; TURN server for reliable relay/NAT traversal. |

**Important implementation note:** the checked-in client README explicitly documents graceful fallback/degraded behaviour for several advanced modules when their matching backend socket or external service is unavailable. In particular, realtime/Yjs, terminal streaming, live DAP stepping, Git write operations, environment provisioning, WebRTC voice, and streaming AI require their respective services/configuration. Treat the table above as an integration checklist, not a claim that every feature is turnkey on a fresh machine.

---

## 🧯 Troubleshooting

| Problem | Likely cause | What to check |
|---|---|---|
| Frontend cannot reach API | Backend is stopped or proxy target is wrong | Confirm backend is running on port `5000` and `VITE_DEV_PROXY_TARGET=http://localhost:5000`. |
| `P1001` / database connection error | PostgreSQL is stopped or URL is incorrect | Start PostgreSQL and verify `DATABASE_URL` and `DIRECT_URL`. |
| Prisma Client missing/out of date | Client was not generated after install/schema change | Run `npx prisma generate` from `server/`. |
| Tables do not exist | Migrations have not been applied | Run `npx prisma migrate deploy` from `server/`. |
| Code execution unavailable | No Judge0 credentials and no ready Docker environment | Configure a Judge0-compatible provider or set up Docker and a project environment. |
| Docker unavailable | Docker Desktop/Engine is not running or socket is inaccessible | Start Docker and verify the daemon is reachable from the backend process. |
| Gemini assistant reports unavailable | Server API key missing/invalid | Set `GEMINI_API_KEY` in `server/.env`, restart the backend, and verify API access. |
| Voice connects only on some networks | STUN-only connectivity may not traverse restrictive NAT/firewalls | Configure a real TURN server and matching `TURN_URL`/`TURN_SECRET`; allow its relay ports. |
| Realtime features do not connect | Socket URL/proxy or token issue | Check browser console, `VITE_SOCKET_URL`, Vite proxy, and backend Socket.IO logs. |
| Port already in use | Another process is listening on `3000` or `5000` | Stop the conflicting process or update the relevant port/proxy configuration consistently. |

---

## 🚀 Production Deployment

A production deployment needs more than the two local development servers. The repository's `DEPLOYMENT.md` covers a production topology using:

- A PostgreSQL database (the deployment guide illustrates Neon) with pooled runtime and direct migration URLs.
- A Node.js 22+ API host with Docker socket access only where container execution/terminal/debugging are enabled.
- A static frontend build served through Nginx, Caddy, Cloudflare Pages, or Vercel.
- Reverse-proxy support for SPA routes, REST API requests, Socket.IO WebSocket upgrades, and unbuffered AI SSE streaming.
- A coturn TURN server for reliable WebRTC relay connectivity.
- Strong JWT/Git/TURN secrets and production-appropriate container isolation.

Read **[`DEPLOYMENT.md`](DEPLOYMENT.md)** before deploying. Do not expose the development configuration directly to the public internet.

---

<div align="center">

### 🏛️ Built on the idea that great software is a team effort.

**One workspace. Shared context. Better collaboration.**

</div>
