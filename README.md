# CrossCheck Me 🛡️

**CrossCheck Me** is a student-campus prototype for spotting contradictions that can appear when campus systems are viewed separately. It brings together example signals from attendance, ID-gate access, campus Wi-Fi, the student portal, and the library to highlight inconsistencies for review.

## What it demonstrates

- Cross-checks events across five sample campus systems.
- Flags possible conflicts such as attendance after a recorded gate exit, a distant portal login near a campus entry, or mismatched library/Wi-Fi activity.
- Explains the evidence behind a detected conflict and suggests a next action.
- Uses Google Gemini as an analysis layer to summarize cross-system issues and recommendations.

> **Demo and privacy note:** The current interface uses sample/mock campus data and demo actions. It is not connected to official SRM University–AP systems, and it does not actually reset passwords, enable MFA, or submit official reports. Do not enter real student credentials or sensitive personal information.

## Tech stack

- React 18 and Vite
- JavaScript
- Node.js HTTP server
- Google Gemini via `@google/genai`
- Tailwind CSS and Lucide icons

## Getting started

### Requirements

- Node.js (a current LTS release is recommended)
- pnpm
- A Google Gemini API key for AI-assisted analysis

### Install and run

```bash
pnpm install
```

Set `GEMINI_API_KEY` in your local environment. Keep the key private and never commit it to the repository.

```bash
pnpm dev
```

The server uses port 3000 by default.

### Available scripts

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Start the app in development mode |
| `pnpm build` | Build the frontend |
| `pnpm start` | Start the server in production mode |
| `pnpm preview` | Preview the Vite build |

## How the demo works

1. The app loads example events from the campus-system data module.
2. Browser-side rules compare enabled systems and detect potential contradictions.
3. The server can send supplied system data to Gemini for structured analysis.
4. The interface presents evidence, severity, and suggested next steps for the user to review.

## API protection

`/api/cross-system-analysis` accepts only a list of known system IDs, and the server builds the prompt from its own data. It also limits request size, rate-limits by connection address and across all users, and caches each result for 10 minutes.

It has no login. Limits and cache are held in memory, so they reset on restart. Behind a reverse proxy, all users may share one per-address limit.

## Project status

CrossCheck Me is a prototype exploring the problem of disconnected systems and fragmented information. Its sample rules and data are intended for demonstration, not for making real security, disciplinary, or administrative decisions.
