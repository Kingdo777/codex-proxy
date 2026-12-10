import { simulatorCommandPrefix, workbenchOperations } from '../../contract.mjs';

export function createBackend({ sendSimulatorCommand }) {
  return Object.fromEntries(workbenchOperations.map(operation => [
    operation, args => sendSimulatorCommand(simulatorCommandPrefix + operation, args),
  ]));
}
