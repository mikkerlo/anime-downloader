import type { Mock } from 'vitest'

/**
 * A `vi.fn()` whose signature doesn't matter. `ReturnType<typeof vi.fn>` no
 * longer says that: since Vitest 5 it may be a constructor, so it isn't callable.
 */
export type AnyMock = Mock<(...args: any[]) => any>
