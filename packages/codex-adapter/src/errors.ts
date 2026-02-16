import type { DiagnosticDetail } from "./types.js";

export class CodexInjectionUnavailableError extends Error {
  readonly diagnostics: DiagnosticDetail[];

  constructor(message: string, diagnostics: DiagnosticDetail[]) {
    super(message);
    this.name = "CodexInjectionUnavailableError";
    this.diagnostics = diagnostics;
  }
}
