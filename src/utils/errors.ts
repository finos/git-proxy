/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { Step } from '../proxy/actions/Step';

export const getErrorMessage = (error: unknown) => {
  return error instanceof Error ? error.message : String(error);
};

/**
 * Lists the causes of an error that its message doesn't mention. Node's fetch reports every network
 * problem as "fetch failed" and keeps the actual error (ENOTFOUND, ECONNREFUSED...) in `cause`.
 */
const getErrorCauses = (error: unknown): string => {
  const message = getErrorMessage(error);
  const causes: string[] = [];
  const seen = new Set<unknown>([error]);
  let cause = error instanceof Error ? error.cause : undefined;

  while (cause instanceof Error && !seen.has(cause)) {
    seen.add(cause);
    const { code } = cause as NodeJS.ErrnoException;
    // The message is empty when several addresses were tried (AggregateError)
    const text = [cause.message, code && !cause.message.includes(code) && `(${code})`]
      .filter(Boolean)
      .join(' ');
    if (![message, ...causes].some((part) => part.includes(text))) {
      causes.push(text);
    }
    cause = cause.cause;
  }

  return causes.map((text) => ` <- ${text}`).join('');
};

/**
 * Logs an error along with its causes. The returned message leaves the causes out, as callers send
 * it to clients and causes can contain internal hosts and addresses.
 */
export const handleErrorAndLog = (error: unknown, messagePrefix?: string): string => {
  const msg = `${messagePrefix ? `${messagePrefix}: ` : ''}${getErrorMessage(error)}`;
  console.error(`${msg}${getErrorCauses(error)}`);
  return msg;
};

export const handleErrorAndThrow = (error: unknown, message?: string) => {
  const msg = getErrorMessage(error);
  console.error(message);
  throw new Error(`${message ? `${message}: ` : ''}${msg}`);
};

export const handleErrorAndLogInStep = (step: Step, error: unknown, messagePrefix?: string) => {
  const msg = `${messagePrefix ? `${messagePrefix}: ` : ''}${getErrorMessage(error)}`;
  step.setError(msg);
};
