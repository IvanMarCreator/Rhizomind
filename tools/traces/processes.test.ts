import { describe, expect, it } from 'vitest';
import { descendants, livingInstances, type ProcessInfo } from './processes.ts';

// Соседние значения FILETIME различимы в CIM, но не в JS Number или Date.
function row(pid: number, parent: number, tick: number, name = 'helper.exe'): ProcessInfo {
  return {
    ProcessId: pid, ParentProcessId: parent, Name: name, CommandLine: null,
    Created: (134_400_000_000_000_000n + BigInt(tick)).toString(),
  };
}

const app = row(10, 90, 100, 'rhizomind.exe');
const browser = row(20, 10, 110, 'msedgewebview2.exe');
const helper = row(30, 20, 110, 'unknown-helper.exe');

describe('снимок дерева процессов Windows', () => {
  it('сохраняет всех потомков с любыми именами и одинаковой меткой времени', () => {
    const nested = row(40, 30, 123, 'nested.exe');
    expect(descendants(app, [nested, helper, app, browser])).toEqual([browser, helper, nested]);
  });

  it('отсекает старую ветвь при переиспользовании PID приложения или промежуточного родителя', () => {
    const old = row(50, 10, 60, 'csrss.exe');
    const oldIntermediate = row(60, 20, 109, 'winlogon.exe');
    const nested = row(70, 60, 122, 'dwm.exe');
    const unrelated = row(80, 50, 123, 'fontdrvhost.exe');
    expect(descendants(app, [app, browser, old, oldIntermediate, nested, unrelated, helper])).toEqual([browser, helper]);
  });

  it('требует исходный экземпляр корня в новом снимке', () => {
    const replacement = row(10, 90, 101, 'rhizomind.exe');
    expect(() => descendants(app, [replacement, browser])).toThrow();
    expect(() => descendants(app, [browser])).toThrow();
  });

  it('при ожидании выхода узнаёт экземпляр по PID и точной метке времени', () => {
    const sameName = row(30, 20, 111, 'unknown-helper.exe');
    const differentPid = row(31, 20, 110, 'unknown-helper.exe');
    expect(livingInstances([browser, helper], [sameName, differentPid, browser])).toEqual([browser]);
    expect(livingInstances([helper], [{ ...helper }])).toEqual([helper]);
  });

  it('сообщает об отсутствии даты у проверяемого экземпляра, не затрагивая посторонние PID', () => {
    const unknown = { ...helper, Created: null };
    expect(() => descendants(app, [app, browser, unknown])).toThrow(/CreationDate/);
    expect(() => livingInstances([helper], [unknown])).toThrow(/CreationDate/);
    expect(livingInstances([browser], [unknown])).toEqual([]);
  });
});
