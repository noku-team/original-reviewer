import { spawn } from "node:child_process";

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "LANG", "TMPDIR", "UV_TOOL_DIR", "UV_PYTHON_INSTALL_DIR"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

export function runGraphifyUpdate(dir: string): Promise<{ ok: boolean; skippedMissing: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("graphify", ["update", "."], { cwd: dir, env: childEnv(), stdio: "ignore", timeout: 90000 });
    child.on("error", (err) => {
      if (typeof err === "object" && "code" in err && err.code === "ENOENT") {
        resolve({ ok: false, skippedMissing: true });
        return;
      }
      resolve({ ok: false, skippedMissing: false });
    });
    child.on("close", (code) => {
      resolve({ ok: code === 0, skippedMissing: false });
    });
  });
}
