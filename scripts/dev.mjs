#!/usr/bin/env node
/* =========================================================
    npm run dev

    1. baixa as imagens de presentes que ainda estejam em links de loja
    2. sobe o servidor do Next
    3. deixa um vigia ligado: ao salvar um presente novo em
       gifts-data.ts, a foto é baixada sozinha
  ========================================================= */

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(ROOT, "scripts", "baixar-imagens.mjs");
const nextBin = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");

// 1) antes de subir, garante que o que já existe está salvo localmente
spawnSync(process.execPath, [script, "--lenient"], { stdio: "inherit", cwd: ROOT });

// 2) servidor do Next (repassa argumentos, ex.: npm run dev -- -p 3001)
const next = spawn(process.execPath, [nextBin, "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  cwd: ROOT,
});

// 3) vigia de presentes novos
const watcher = spawn(process.execPath, [script, "--watch", "--skip-initial"], { stdio: "inherit", cwd: ROOT });

const stopAll = () => {
  watcher.kill();
  next.kill();
};

process.on("SIGINT", stopAll);
process.on("SIGTERM", stopAll);
next.on("exit", (code) => {
  watcher.kill();
  process.exit(code ?? 0);
});
