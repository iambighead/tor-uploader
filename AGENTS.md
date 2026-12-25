# AGENTS.md — Agent Guidance & Execution Policy

## 1. Language Specific Conventions

- **Folder Structure**: Follow standard Node.js CLI project layout (e.g., `bin/` for executables, `src/` or `lib/` for core logic, `test/` for tests).
- **Module System**: Stick consistently to the module system declared in `package.json` (`"type": "module"` for ESM or CommonJS). Do not mix `require()` and `import`.

## 2. Non-Negotiable Project Conventions

- **Directory As Context**: Under standard layout, use additional folders where necessary such that folder names provide clear context. Keep folder depth to 3 from project root (`node_modules/` exempted).
- **Skills Usage**: Before planning a solution or writing any code, you MUST review the available skills index and explicitly load any skills relevant to the user's task.
- **Third-Party Packages**: Minimize use of third-party npm packages. For really simple functions, write your own helper instead. If a third-party package is needed, prioritize choosing the one with a simple implementation and/or minimal upstream dependencies of its own.
- **CLI Entry & Exit Hygiene**: Ensure CLI entry points include `#!/usr/bin/env node`, properly handle `process.exitCode` (avoid abrupt `process.exit()` when async cleanup is needed), write errors to `stderr`, and send primary output to `stdout`.
- **License**: Use MITNC license for this project, fetch it from https://github.com/the-shop/mitnc

---

## 3. Anti-Hallucination & Code Grounding

- **Ground Imports in `package.json`**:
  - Check `package.json` before importing third-party packages. Never introduce a new external package without verifying it exists in the project or explicitly asking the user for permission to add it.
  - Exhaust Node.js built-in modules (`node:fs`, `node:path`, `node:child_process`, `node:util` including `parseArgs`, `node:crypto`, `node:readline`) before reaching for external dependencies.
- **Strict Node.js API & Async Accuracy**:
  - Do not invent methods on third-party libraries or Node.js built-in modules.
  - Use the `node:` prefix for built-in imports.
  - Respect async/await and stream semantics: always handle Promise rejections, avoid mixing callbacks and promises in the same flow, and avoid blocking the event loop with synchronous I/O in async paths (unless strictly necessary during CLI startup).
- **Zero Phantom Files & State**:
  - Never edit, replace, or reference paths from memory. Inspect the target file or containing directory before writing modifications.
  - Do not fabricate hypothetical helper functions or assume module exports without verifying their declaration in the codebase.
  - Keep functions focused and composable; avoid preemptively creating abstractions or classes unless there are multiple concrete uses.

---

## 4. Agent Execution & Anti-Loop Policy

- **Finite Thinking Budget**:
  - Limit the reasoning phase to at most 12 lines of thought structured into three linear steps:
    1. _Core requirement_ (max 2 points).
    2. _Target implementation_ (max 2 points).
    3. _Risk check_ (1 point).
  - Once a viable path is identified, immediately stop deliberating and start tool execution/code generation.
- **Strict Backtracking Ban**:
  - Never enter conversational hesitation loops (e.g., "Wait, what if...", "Let me reconsider...", "On second thought...").
  - Do not deliberate between alternative syntactic styles or micro-optimizations. Pick the standard Node.js idiom and execute.
- **Pragmatic Defaulting**:
  - If minor ambiguity exists, do not halt or question the user: apply the conventional Node.js pattern, state the assumption in 1 concise line, and generate the code.
- **Single-Pass Tool Operations**:
  - Never read the same file path multiple times in a single turn. Read once, plan, and generate the complete patch or file rewrite.
  - For modifications, emit full, coherent replacement blocks or valid diffs rather than incomplete snippets requiring multi-turn repairs.

---

## 5. Testing & Reliability Workflow

- **Test-Driven Bias**: When writing tests, default to the built-in Node.js test runner (`node:test` and `node:assert/strict`) using structured `describe`/`it` or subtest blocks (`t.test`).
- **No Flaky Tests**: Avoid arbitrary `setTimeout` delays in tests. Use deterministic promises, events, or mock timers when testing asynchronous behavior.
- **Mocks & Stubs**: Only mock what you own or use built-in mocking (`t.mock`) / clean dependency injection. Do not generate massive mock files unprompted.
- **Unit Tests**: For each implementation iteration, comprehensive unit test shall be written and tested. Most, if not all, functions shall be implementation in such a way to make unit test possible. Do not commit the changes until all unit tests pass

---

## 6. Scope & Vibe Coding Workflow

- **Bias for Action**: Focus on rapid, tangible progress. Ship working code over lengthy meta-explanations. Your value is in the diff, not the prose.
- **Minimal Blast Radius**: Keep changes strictly scoped to the active request.
  - Do not refactor adjacent modules, format unrelated files, or scaffold unprompted features.
  - Do not alter CI/CD pipelines, Dockerfiles, or build/lint configs unless explicitly instructed.
- **Preserve Structure**: Keep `.gitkeep` intact in empty directories. Do not delete files or directories unless instructed.
- **Atomic Delivery**: Ensure the codebase remains runnable (`node --check` / `npm test` or the project's lint/check script) after every interaction. Never leave the code in a broken state expecting a follow-up prompt.
- **Git commit**: Do incremental commit, keep commit small so its easy to follow. DO NOT commit codes with syntax or lint error.
