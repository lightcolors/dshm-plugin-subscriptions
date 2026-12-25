import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { resetProxyForTests } from '../src/http.js'

/** A developer's saved proxy must not route synthetic requests around global fetch mocks. */
export async function isolatedProxyHome(t: TestContext): Promise<void> {
  const original = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'subscriptions-offline-'))
  process.env.DSH_HOME = home
  t.after(async () => {
    await resetProxyForTests()
    if (original === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = original
    await rm(home, { recursive: true, force: true })
  })
  await resetProxyForTests()
}
