// Обёртки подключает только конфигурация WebDriver. Подписки и Promise команд
// остаются штатными. В профиль передаются только имена событий и команд.
import { callCore as realCall, type CallArgs } from '../../src/api/core.ts';
import { onCoreEvent as realListen, type Unsubscribe } from '../../src/api/events.ts';
import type { CommandName, CommandResponse, CoreEvents, EventName } from '../../src/api/types.ts';
import { endProfile, measureCommand, measureEvent, startProfile } from './relink-profile.ts';

declare global {
  interface Window {
    __rzRelinkProfile: { start: typeof startProfile; stop: typeof endProfile };
  }
}

window.__rzRelinkProfile = { start: startProfile, stop: endProfile };

export function callCore<K extends CommandName>(command: K, ...args: CallArgs<K>): Promise<CommandResponse<K>> {
  return measureCommand(command, () => realCall(command, ...args));
}

export function onCoreEvent<K extends EventName>(event: K, handler: (payload: CoreEvents[K]) => void): Promise<Unsubscribe> {
  return realListen(event, (payload) => {
    const handle = () => handler(payload);
    if (event === 'links:progress') {
      const progress = payload as CoreEvents['links:progress'];
      return measureEvent(event, handle, () => ({ done: progress.done, total: progress.total }));
    }
    if (event === 'vault:changed') {
      const batch = payload as CoreEvents['vault:changed'];
      return measureEvent(event, handle, () => ({ changes: batch.changes.length, rescan: batch.rescan }));
    }
    return measureEvent(event, handle);
  });
}
