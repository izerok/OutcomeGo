import { authErrorMessage as baseAuthErrorMessage } from "@outcomego/product-core/auth-feedback";
import { localizeEnterpriseErrorMessage } from "./request-errors";

export function authErrorMessage(cause: unknown, fallback: string): string {
  const formatted = baseAuthErrorMessage(cause, fallback);
  return localizeEnterpriseErrorMessage(cause, formatted) ?? formatted;
}
