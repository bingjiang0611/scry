import { ipcRenderer } from 'electron'
import type { WorkspaceSelectionApi } from '../shared/workspace-selection'

export const workspaceSelectionApi = {
  tools: {
    read: request => ipcRenderer.invoke('workspaceSelection:tools', request),
    configure: request => ipcRenderer.invoke('workspaceSelection:configure', request),
    snapshot: request => ipcRenderer.invoke('workspaceSelection:snapshot', request)
  },
  read: request => ipcRenderer.invoke('workspaceSelection:read', request),
  prepare: request => ipcRenderer.invoke('workspaceSelection:prepare', request),
  inspectStart: request => ipcRenderer.invoke('workspaceSelection:inspectStart', request),
  validateBranch: request => ipcRenderer.invoke('workspaceSelection:validateBranch', request),
  cancelStart: request => ipcRenderer.invoke('workspaceSelection:cancelStart', request)
} satisfies WorkspaceSelectionApi
