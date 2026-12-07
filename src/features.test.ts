import { DeadLetterError, type RabbitMQClient } from '@linagora/rabbitmq-client'
import postgres from 'postgres'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest'
import { billingHandler, consumeBilling, ScribePlans } from './features.ts'
import { createTestDb, type TestDb } from './testing.ts'
import { UpstreamError } from './upstream.ts'

const properties = (routingKey: string) => ({
  exchange: 'billing',
  routingKey,
  headers: {}
})

describe('ScribePlans', () => {
  let testDb: TestDb
  let sql: postgres.Sql
  let plans: ScribePlans

  beforeAll(async () => {
    testDb = await createTestDb()
    sql = postgres(testDb.url, { onnotice: () => undefined })
    plans = new ScribePlans(sql)
    // Twice, as two replicas starting together would
    await Promise.all([plans.migrate(), new ScribePlans(sql).migrate()])
  })

  beforeEach(async () => {
    await sql`truncate scribe_plans`
  })

  afterAll(async () => {
    await sql.end()
    await testDb.drop()
  })

  it('is off for an email whose plan and domain are unknown', async () => {
    expect(await plans.scribeOf('alice@acme.com')).toBe(false)
  })

  it('takes the plan of the domain when the email has none', async () => {
    await plans.set('domain', 'acme.com', true)

    expect(await plans.scribeOf('alice@acme.com')).toBe(true)
  })

  it('prefers the plan of the email to the one of its domain', async () => {
    await plans.set('domain', 'acme.com', true)
    await plans.set('user', 'alice@acme.com', false)

    expect(await plans.scribeOf('alice@acme.com')).toBe(false)
  })

  it('keeps the last plan, whatever the case of the name', async () => {
    await plans.set('user', 'Alice@Acme.com', true)
    await plans.set('user', 'alice@acme.com', false)

    expect(await plans.scribeOf('ALICE@acme.com')).toBe(false)
  })

  it('turns a database that cannot be reached into an upstream failure', async () => {
    const unreachable = postgres('postgres://nobody@127.0.0.1:1/none', {
      connect_timeout: 1
    })
    try {
      await expect(
        new ScribePlans(unreachable).scribeOf('alice@acme.com')
      ).rejects.toBeInstanceOf(UpstreamError)
    } finally {
      await unreachable.end()
    }
  })
})

describe('billingHandler', () => {
  const plans = {
    set: vi.fn<
      (kind: 'user' | 'domain', name: string, scribe: boolean) => Promise<void>
    >(() => Promise.resolve())
  }
  const handle = billingHandler(plans)

  beforeEach(() => {
    plans.set.mockClear()
  })

  it('stores the Scribe of a user plan', async () => {
    await handle(
      {
        twakeId: 'alice',
        internalEmail: 'alice@twake.app',
        isPaying: true,
        features: { mail: { storageQuota: 1 }, ai: { scribe: true } }
      },
      properties('subscription.changed')
    )

    expect(plans.set).toHaveBeenCalledWith('user', 'alice@twake.app', true)
  })

  it('stores the Scribe of an organization plan under its domain', async () => {
    await handle(
      {
        domain: 'acme.com',
        isPaying: true,
        features: { stack: { featureSets: ['premium'] }, ai: { scribe: true } }
      },
      properties('domain.subscription.changed')
    )

    expect(plans.set).toHaveBeenCalledWith('domain', 'acme.com', true)
  })

  it('turns the Scribe off for a plan without AI', async () => {
    await handle(
      { domain: 'acme.com', features: { mail: { storageQuota: 1 } } },
      properties('domain.subscription.changed')
    )

    expect(plans.set).toHaveBeenCalledWith('domain', 'acme.com', false)
  })

  it('keeps the stored Scribe when the message carries no features', async () => {
    await handle(
      { domain: 'acme.com', mailDnsConfigurationValidated: true },
      properties('domain.subscription.changed')
    )

    expect(plans.set).not.toHaveBeenCalled()
  })

  it('keeps the stored Scribe when the features are null', async () => {
    await handle(
      { internalEmail: 'alice@twake.app', features: null },
      properties('subscription.changed')
    )

    expect(plans.set).not.toHaveBeenCalled()
  })

  it('sends a message it cannot read to the dead letters, without retrying', async () => {
    await expect(
      handle(
        { internalEmail: 'not an email', features: {} },
        properties('subscription.changed')
      )
    ).rejects.toBeInstanceOf(DeadLetterError)
    expect(plans.set).not.toHaveBeenCalled()
  })
})

describe('consumeBilling', () => {
  it('closes the client when it cannot subscribe', async () => {
    const client = {
      init: vi.fn(() => Promise.resolve()),
      subscribe: vi.fn(() => Promise.reject(new Error('no billing exchange'))),
      close: vi.fn(() => Promise.resolve())
    }

    await expect(
      consumeBilling(client as unknown as RabbitMQClient, {
        set: () => Promise.resolve()
      })
    ).rejects.toThrow('no billing exchange')
    expect(client.close).toHaveBeenCalled()
  })
})
