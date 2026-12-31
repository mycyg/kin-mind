import { useLater as useChanges } from '../../almanac/days/later.js'
export function useLater() {
  const { put, take } = useChanges()
  return { later: put, cancel: take }
}
