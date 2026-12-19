/** Сбой общего сценария при неверном номере. Пустое значение нельзя превращать в 0 или NaN. */
export function item<T>(items: ArrayLike<T>, index: number): T {
  const value = items[index];
  if (value === undefined) throw new Error('Не найден элемент последовательности');
  return value;
}
