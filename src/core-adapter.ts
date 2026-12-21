import * as actionsCore from '@actions/core';
import type { CoreAdapter } from './types.js';

export function createDefaultCoreAdapter(): CoreAdapter {
  return {
    getInput: (name) => actionsCore.getInput(name),
    setOutput: (name, value) => actionsCore.setOutput(name, value),
    setSecret: (secret) => actionsCore.setSecret(secret),
    saveState: (name, value) => actionsCore.saveState(name, value),
    getState: (name) => actionsCore.getState(name),
    info: (message) => actionsCore.info(message),
    notice: (message) => actionsCore.notice(message),
    warning: (message) => actionsCore.warning(message),
    error: (message) => actionsCore.error(message),
    setFailed: (message) => actionsCore.setFailed(message),
  };
}
