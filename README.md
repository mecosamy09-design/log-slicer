# LogSlicer UI • Smart Log Slicer & N+1 Bottleneck Detector

A fast, local-first, developer-focused observability web application built with **Angular 21 (Standalone Components & Signals)**, **Tailwind CSS**, and **Web Workers**.

Designed to parse, clean, trace, and diagnose latency bottlenecks and **N+1 HTTP/DB call anti-patterns** in microservice logs with 100% client-side privacy.

---

## ⚡ Architecture & Design Highlights

- **100% Client-Side Privacy:** All log parsing, multi-line grouping, noise filtering, and N+1 detection execute inside a dedicated **Web Worker (`log-analyzer.worker.ts`)**. Production logs never leave the browser.
- **Non-Blocking Streaming:** Large multi-megabyte log files are processed asynchronously in the Web Worker without locking the UI thread.
- **Smart N+1 Loop Folding:** Repeated N+1 query sequences (e.g. 25 consecutive `SELECT * FROM branches WHERE branch_id = ?` calls) are automatically folded into a single collapsible accordion banner in the waterfall view.
- **Live Interactive Noise Filters:** Toggle Health & Metrics, Security / Auth Filters, or CORS `OPTIONS` in real time without re-uploading the file.
- **Modern Observability UI:** Dark-mode dashboard inspired by Jaeger, Grafana Tempo, and Datadog.

---

## 🚀 Getting Started

### Prerequisites
- Node.js `v20+`
- npm `10+`

### Installation & Development Server

```bash
# Navigate to the UI project
cd log-slicer-ui

# Install dependencies
npm install

# Start development server
npm start
# or
npx ng serve --port 4200
```

Navigate to `http://localhost:4200/` in your browser.

---

## 🧪 Running Unit Tests

The project includes unit tests for the worker engine, SQL/HTTP normalizers, multi-line grouping, and Angular components via Vitest:

```bash
# Run unit tests once
npm test -- --watch=false

# Watch mode
npm test
```

---

## 📦 Production Build

```bash
npm run build
```

The production output will be generated in `dist/log-slicer-ui`.

---

## 📂 Project Structure

```
log-slicer-ui/
├── src/
│   ├── app/
│   │   ├── models/
│   │   │   └── log-entry.model.ts       # Type definitions for entries, traces, N+1 patterns, waterfall
│   │   ├── workers/
│   │   │   ├── log-analyzer.worker.ts   # Web Worker: parsers, normalizers, filters, trace reconstruction
│   │   │   └── log-analyzer.worker.spec.ts # Vitest unit tests (SQL/HTTP normalizers, folding, N+1)
│   │   ├── services/
│   │   │   └── log-analyzer.service.ts  # Angular Signal-based state service & worker manager
│   │   ├── mocks/
│   │   │   └── sample-logs.mock.ts      # Built-in realistic microservices log dataset
│   │   ├── components/
│   │   │   ├── ingestion-modal/         # Drag & Drop, Quick Paste (Ctrl+V), and 1-Click Demo
│   │   │   ├── top-header/              # Sticky header, KPI metric pills, live noise filter toggles
│   │   │   ├── n1-alerts/               # Actionable N+1 cards with "Inspect in Trace"
│   │   │   └── trace-explorer/          # Split-pane trace list & visual waterfall with folded loops
│   │   ├── app.ts                       # Standalone Root App component
│   │   ├── app.html                     # App layout template
│   │   └── app.spec.ts                  # App integration tests
│   ├── styles.css                       # Global Tailwind CSS imports & dark theme styling
│   └── main.ts                          # Angular standalone bootstrap
├── package.json
├── angular.json
└── README.md
```
