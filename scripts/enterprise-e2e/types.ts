export interface ContractMismatchRecord {
  id: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM";
  scenarioId: number;
  title: string;
  mainRepoLocation: string;
  hubRepoLocation: string;
  evidence: string;
  suggestedFix: string;
}

export interface ScenarioCheck {
  name: string;
  passed: boolean;
  evidence: string;
  contractMismatch?: ContractMismatchRecord;
}

export interface ScenarioResult {
  id: number;
  name: string;
  status: "PASS" | "FAIL";
  durationMs: number;
  checks: ScenarioCheck[];
  mismatches: ContractMismatchRecord[];
  error?: string;
}

export class ScenarioRecorder {
  readonly checks: ScenarioCheck[] = [];
  readonly mismatches: ContractMismatchRecord[] = [];

  record(
    name: string,
    passed: boolean,
    evidence: string,
    contractMismatch?: ContractMismatchRecord
  ): void {
    this.checks.push({ name, passed, evidence, contractMismatch });
    if (contractMismatch) {
      this.mismatches.push(contractMismatch);
    }
  }

  assert(condition: boolean, name: string, evidence: string): void {
    this.record(name, condition, evidence);
  }
}

export interface HttpResponse<T = any> {
  status: number;
  ok: boolean;
  headers: Headers;
  data: T;
  rawText: string;
}
