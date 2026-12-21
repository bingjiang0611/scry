import { useEffect, useState, useSyncExternalStore } from 'react'
import { machinesSnapshot, subscribeMachines, type MachinesState } from '../machines-store'

export function useMachines(): MachinesState {
  return useSyncExternalStore(subscribeMachines, machinesSnapshot, machinesSnapshot)
}

/**
 * 页头「x 秒前更新」的时钟。只让这一个标签重渲染，不读任何数据：
 * 没有它，标签会停在打开页面那一刻的秒数，等于写错时间。
 */
export function useSampleAge(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [])
  return now
}
