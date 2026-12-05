import { useAppState } from './app-state'
import { useAppInteraction } from './app-interaction'
export { scrollChatTargetIntoView } from './chat-scroll'

export function App() {
  const appState = useAppState()
  return useAppInteraction({ state: appState })


}


export {
  applySessionArchiveEffects,
  migrateSessionComposerDraft,
  updateSessionComposerDraft
} from './app-model'
export * from './app-model'
