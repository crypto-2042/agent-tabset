import { expect, it } from 'vitest';
import { protocolError } from '../../packages/protocol/src/index.js';
import { userError } from '../../apps/extension/ui/recovery.js';

it('explains uncertain outcomes without encouraging an automatic retry', () => {
  expect(userError(protocolError('OUTCOME_UNKNOWN'))).toContain(
    'Do not submit again',
  );
  expect(userError(protocolError('REQUEST_TIMEOUT'))).toContain(
    'Check whether',
  );
  expect(userError(protocolError('WEBMCP_TOOL_NOT_FOUND'))).toContain(
    'check its tools again',
  );
  expect(userError(protocolError('GATEWAY_DISCONNECTED'))).toContain(
    'run diagnostics',
  );
  expect(userError(protocolError('HOST_PERMISSION_REQUIRED'))).toContain(
    'site access',
  );
  expect(userError(protocolError('USER_SCRIPTS_UNAVAILABLE'))).toContain(
    'Allow User Scripts',
  );
  expect(userError(protocolError('OUTCOME_UNKNOWN'), true)).toContain(
    'OUTCOME_UNKNOWN',
  );
});
