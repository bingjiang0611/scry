type FixtureScryFunction = (...args: unknown[]) => Promise<undefined>
export type FixtureScryStub = Record<string, unknown> & FixtureScryFunction

function createStub(): FixtureScryStub {
  const children = new Map<string, unknown>()
  const target = function () {
    return Promise.resolve(undefined)
  }
  const proxy = new Proxy(target, {
    get(target, property, receiver) {
      if (typeof property !== 'string') return Reflect.get(target, property, receiver)
      if (Reflect.has(target, property)) return Reflect.get(target, property, receiver)
      if (property === 'then') return undefined
      if (/^(?:on|subscribe)[A-Z]/.test(property)) return () => () => {}
      if (/^(?:is|has|can)[A-Z]/.test(property)) return false
      if (!children.has(property)) children.set(property, createStub())
      return children.get(property)
    },
    has(target, property) {
      if (typeof property === 'string' && children.has(property)) return true
      return Reflect.has(target, property)
    }
  })
  return proxy as unknown as FixtureScryStub
}

export function createFixtureScryStub(): FixtureScryStub {
  return createStub()
}
