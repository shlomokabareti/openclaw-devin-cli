/** Activation-time Devin readiness checks. These probe auth/catalog only; they never run a model turn. */
import { execFile } from "node:child_process";
import { parseDevinCatalog } from "./reasoning-families.js";

function runDevin(
  command: string,
  args: string[],
  signal: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        timeout: 20_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, CI: "1", NO_COLOR: "1" },
        signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || stdout.trim() || error.message;
          reject(new Error(detail));
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });
}

/** Verify Devin credentials and exact model availability without inference. */
export async function verifyDevinSetup(params: {
  command: string;
  model: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}): Promise<void> {
  params.assertCurrent();
  try {
    await runDevin(params.command, ["auth", "status", "--process-model", "in-process"], params.signal);
  } catch (error) {
    throw new Error(
      `Devin CLI is not signed in or its credentials are unusable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  params.assertCurrent();
  let output: string;
  try {
    ({ stdout: output } = await runDevin(
      params.command,
      ["models", "list", "--format", "json", "--process-model", "in-process"],
      params.signal,
    ));
  } catch (error) {
    throw new Error(
      `Devin CLI model catalog is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  params.assertCurrent();
  const wanted = params.model.trim().toLowerCase();
  const available = new Set(
    parseDevinCatalog(output)
      .flatMap((family) => family.variants ?? [])
      .flatMap((variant) => (variant.model_uid ? [variant.model_uid.toLowerCase()] : [])),
  );
  if (!available.has(wanted)) {
    throw new Error(`Devin model "${params.model}" is not available to this account`);
  }
}
