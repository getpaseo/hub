import type { HubWorkflowIntegration } from "../../workflows/integration-contract.js";
import {
  parseMockSignalRequest,
  validateMockIntegrationStep,
  type MockSignalRequest,
  type MockStepValidationIssue,
} from "./internal/schemas.js";
import { createMockStep } from "./internal/step.js";
import {
  createMockWaitSignalEvent,
  createMockWaitStep,
  MOCK_WAIT_SIGNAL_EVENT,
} from "./internal/wait.js";

export const MOCK_WORKFLOW_INTEGRATION_ID = "mock";

export {
  createMockWaitSignalEvent,
  MOCK_WAIT_SIGNAL_EVENT,
  parseMockSignalRequest,
  validateMockIntegrationStep,
};

export type { MockSignalRequest, MockStepValidationIssue };

/**
 * Opt-in deterministic workflow integration (`mock.step` and `mock.wait`) used to test
 * multi-state `version: 2` workflows end-to-end without GitHub API calls or LLM execution.
 */
export function createMockWorkflowIntegration(): HubWorkflowIntegration {
  return {
    id: MOCK_WORKFLOW_INTEGRATION_ID,
    steps: {
      step: createMockStep(),
      wait: createMockWaitStep(),
    },
  };
}
