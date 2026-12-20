/* ==========================================================
   Posts. Add a new object to POSTS to publish an article.
   Body is lightweight Markdown:
     ## / ### headings, paragraphs, - / 1. lists, **bold**, *italic*,
     \`inline code\`, [link](url), ~~~lang fenced code, | tables |,
     > !tldr ...   > !note ...   > !warn ...  callouts,
     :::fig <name>   inline diagram,   :::demo <name>  interactive demo.
   (Inside this file, write inline-code backticks as \` .)
   ========================================================== */
window.POSTS = [
{
  slug: "optimistic-locking-lost-updates-spring-boot",
  title: "The lost update: optimistic locking with @Version, and when to lock for real",
  dek: "Two requests read the same row, both change it, and one change silently disappears. No error, no log line. Here's how lost updates happen in Spring Boot and Postgres, and how to choose between an atomic UPDATE, @Version and SELECT ... FOR UPDATE.",
  date: "2026-12-21",
  tags: ["postgres", "spring-boot", "concurrency", "databases"],
  body: `
> !tldr A read-modify-write in application code (\`load\`, change, \`save\`) loses updates under concurrency, even inside a transaction, because Postgres's default \`READ COMMITTED\` doesn't stop it. Prefer a single **atomic \`UPDATE\`** when the change fits in SQL. Use **optimistic locking** (\`@Version\`) when conflicts are rare and you can retry or tell the user. Use a **pessimistic lock** (\`SELECT ... FOR UPDATE\`) when conflicts are common and retrying is expensive. For edits made in a UI, carry the version to the client and back.

## A bug that leaves no trace

Two requests update the same wallet at almost the same time:

:::fig lostupdate

Both read a balance of 100. One adds 50, the other subtracts 30. Both save. The final balance is 70 or 150 depending on who commits last, when it should be 120. Nothing failed, nothing was logged, and the database is happy: each \`UPDATE\` was valid on its own.

The code that does this looks perfectly reasonable:

~~~java
@Transactional
public void credit(long walletId, BigDecimal amount) {
    Wallet w = wallets.findById(walletId).orElseThrow();
    w.setBalance(w.getBalance().add(amount));
    // Hibernate flushes: UPDATE wallet SET balance = ? WHERE id = ?
}
~~~

\`@Transactional\` doesn't help here. Under \`READ COMMITTED\`, the default in Postgres, the second transaction's \`UPDATE\` waits for the first to commit and then simply overwrites the row with the value it calculated from a stale read.

## Option 1: let the database do the arithmetic

If the change can be expressed in SQL, do it in one statement. The row lock taken by the \`UPDATE\` makes it safe, and there's nothing to retry:

~~~java
@Modifying
@Query("""
    update Wallet w
       set w.balance = w.balance - :amount
     where w.id = :id and w.balance >= :amount
    """)
int debit(@Param("id") long id, @Param("amount") BigDecimal amount);
~~~

The second update re-reads the committed row before applying itself, so both changes land. The \`balance >= :amount\` condition also enforces the business rule atomically: if it returns \`0\`, there wasn't enough money and you can reject the request.

This is the cheapest and safest fix, and it covers counters, balances, stock levels and status transitions (\`where status = 'PENDING'\`). Two caveats: a bulk JPQL update skips the persistence context, so don't keep using a stale \`Wallet\` entity in the same transaction afterwards, and it doesn't increment a \`@Version\` column unless you do that yourself in the statement.

## Option 2: optimistic locking with @Version

When the logic doesn't fit in one statement, for example when you need to validate in Java or several fields change together, add a version column:

~~~java
@Entity
class Wallet {
    @Id Long id;
    BigDecimal balance;

    @Version
    long version;
}
~~~

Now Hibernate writes \`UPDATE wallet SET balance = ?, version = version + 1 WHERE id = ? AND version = ?\`. If another transaction changed the row in the meantime, the version no longer matches, zero rows are updated, and Hibernate throws. Spring translates it to \`ObjectOptimisticLockingFailureException\`.

Nothing is locked while you work, so readers and unrelated writers never wait. The cost moves to the loser of a race, who has to **retry or give up**.

### Retrying correctly

A retry has to start a **new transaction** and reload the entity; retrying inside the failed transaction just fails again. Keep the retry outside the transactional method:

~~~java
@Service
class WalletService {
    private final WalletWriter writer;   // a separate bean, so the proxy applies

    @Retryable(retryFor = ObjectOptimisticLockingFailureException.class,
               maxAttempts = 3, backoff = @Backoff(delay = 20, multiplier = 2, random = true))
    public void credit(long walletId, BigDecimal amount) {
        writer.credit(walletId, amount);  // each attempt is a fresh transaction
    }
}

@Component
class WalletWriter {
    @Transactional
    public void credit(long walletId, BigDecimal amount) {
        Wallet w = wallets.findById(walletId).orElseThrow();
        w.setBalance(w.getBalance().add(amount));
    }
}
~~~

(\`@Retryable\` here is from Spring Retry and needs \`@EnableRetry\`.) Only retry operations that are safe to repeat: if the method also calls a payment provider or publishes a message, a retry repeats that too, and you need [idempotency keys](#/blog/idempotency-keys-pay-once) or an [outbox](#/blog/transactional-outbox-kafka-spring-boot).

## Option 3: pessimistic locking

If the same rows are contended all the time, optimistic locking turns into a storm of retries. Then it's cheaper to queue up on the row:

~~~java
@Lock(LockModeType.PESSIMISTIC_WRITE)
@Query("select w from Wallet w where w.id = :id")
Optional<Wallet> findForUpdate(@Param("id") long id);
~~~

This issues \`SELECT ... FOR UPDATE\`. The second transaction blocks on the read until the first commits, then reads the fresh value, so the read-modify-write is correct without retries.

Rules that keep it from hurting:

- **Keep the transaction short.** No HTTP calls or slow work while holding the lock; every other request for that row is waiting.
- **Lock rows in a consistent order.** If a transfer locks wallet A then B, and another locks B then A, Postgres will detect a deadlock and abort one of them. Lock the lower id first.
- **Bound the wait.** \`SET LOCAL lock_timeout = '2s'\` at the start of the transaction turns an endless queue into a fast error. For job queues, \`FOR UPDATE SKIP LOCKED\` lets workers take different rows instead of waiting.

## Which one?

| Situation | Use |
|---|---|
| Change fits in one SQL statement (counters, balances, status moves) | Atomic \`UPDATE ... WHERE\` |
| Logic in Java, conflicts rare | \`@Version\` and retry |
| A person edited a form that might be stale | \`@Version\` carried to the client, return a conflict |
| Hot rows, conflicts common, retries expensive | \`SELECT ... FOR UPDATE\` |
| Several rows and complex invariants | \`SERIALIZABLE\` isolation with retry, or redesign the write |

## The full-stack version: two browser tabs

Lost updates aren't only a backend race. A user opens an order in two tabs, or two support agents edit the same customer. Each submits a form built from an old read, and the second save wipes the first.

Send the version to the client and require it back:

~~~http
GET /customers/42
ETag: "7"

PUT /customers/42
If-Match: "7"
~~~

On the server, compare it **explicitly** with the current version before applying the change:

~~~java
@Transactional
public Customer update(long id, long expectedVersion, CustomerForm form) {
    Customer c = customers.findById(id).orElseThrow();
    if (c.getVersion() != expectedVersion) {
        throw new StaleEditException(id);   // map to 412 Precondition Failed (If-Match) or 409
    }
    c.apply(form);
    return c;
}
~~~

The explicit check matters. If you load the entity and copy the form onto it, \`@Version\` only protects you from changes made *during this request*, not from the minutes the user spent looking at an old screen. In the UI, handle the conflict by showing what changed and letting the user reapply their edit, not by retrying silently.

## Checklist

- Treat every load-change-save as a possible lost update, \`@Transactional\` or not.
- Push simple changes into one atomic \`UPDATE ... WHERE\`, and check the row count.
- Add \`@Version\` to entities that are edited concurrently, and retry in a new transaction.
- Use \`FOR UPDATE\` for hot rows, with short transactions, consistent lock order and a \`lock_timeout\`.
- Carry the version through your API (\`ETag\` / \`If-Match\`) for anything edited in a UI, and compare it explicitly.
- Never retry side effects without idempotency.
`
},
{
  slug: "zero-downtime-schema-changes-postgres",
  title: "Changing a Postgres schema without downtime: expand, migrate, contract",
  dek: "A rolling deploy means old and new versions of your app share one database for a while. Here's how to rename columns, add NOT NULL and build indexes in Postgres without locking the table or breaking the pods that haven't updated yet.",
  date: "2026-12-18",
  tags: ["postgres", "spring-boot", "kubernetes", "databases"],
  body: `
> !tldr During a rolling deploy, the old and new versions of your service run against the same database at the same time, so every migration has to work with **both**. Never rename or drop in one step: **expand** (add the new thing), **migrate** (dual-write, backfill), then **contract** (remove the old thing) in a later release. In Postgres, set a \`lock_timeout\` so a migration can't freeze the table while it waits, build indexes \`CONCURRENTLY\`, and add constraints as \`NOT VALID\` first, then validate them.

## The problem: two versions, one database

In a [rolling deploy on Kubernetes](#/blog/zero-downtime-deploys-spring-boot-kubernetes), new pods start while old pods are still serving traffic. With Flyway or Liquibase running at startup, the first new pod migrates the schema, and the old pods keep running against the *migrated* schema until they're replaced. If you roll back, the old version runs against the new schema again.

So a migration that only the new code understands breaks the old code mid-deploy. Renaming \`cust_ref\` to \`customer_id\` in one migration means every old pod starts failing with \`column "cust_ref" does not exist\` the moment the rename commits.

The fix isn't a clever migration. It's splitting one change into several releases.

## Expand, migrate, contract

:::fig expand

Take the rename as the example: \`orders.cust_ref\` should become \`orders.customer_id\`.

1. **Expand.** Add \`customer_id\` as a nullable column. Nothing reads it yet, so old code doesn't care.
2. **Migrate.** Release a version that writes **both** columns and reads \`customer_id\`, falling back to \`cust_ref\` when it's null. Then backfill the old rows.
3. **Enforce.** Once every row has a value, add \`NOT NULL\` and any index or foreign key the new column needs.
4. **Switch.** Release a version that reads and writes only \`customer_id\`.
5. **Contract.** In a later release, once you're sure you won't roll back to a version that still uses \`cust_ref\`, drop it.

At every step, the version that's running and the version before it both work against the schema. That's the whole rule. It takes more releases, but each one is boring, and boring is what you want from a schema change.

## Locks: the part that actually takes you down

Most \`ALTER TABLE\` forms need an \`ACCESS EXCLUSIVE\` lock on the table, even the ones that finish in a millisecond. Taking the lock is the dangerous bit, not holding it.

If a long-running query or an idle-in-transaction session holds any lock on \`orders\`, your \`ALTER TABLE\` waits for it. While it waits, **every new query on \`orders\` queues behind the \`ALTER\`**, including simple \`SELECT\`s. A "1 ms" migration that waits 40 seconds for a slow report becomes a 40-second outage for that table.

Two settings prevent this:

~~~yaml
spring:
  flyway:
    init-sqls: SET lock_timeout = '5s'
~~~

With a \`lock_timeout\`, the migration gives up after 5 seconds instead of queueing traffic behind it. The deploy fails and you retry it at a quieter moment, which is a much better outcome than a frozen table. Also make sure \`idle_in_transaction_session_timeout\` is set on the database, so a forgotten open transaction can't block migrations forever.

## What's safe in Postgres, and what isn't

| Change | What happens | Safe way |
|---|---|---|
| Add a nullable column | Metadata only, instant | Fine as is |
| Add a column with a constant default | Instant since Postgres 11 | Fine as is. A volatile default like \`gen_random_uuid()\` rewrites the table |
| \`SET NOT NULL\` | Scans the whole table under an exclusive lock | Add a \`CHECK ... NOT VALID\`, validate it, then \`SET NOT NULL\` |
| Create an index | Plain \`CREATE INDEX\` blocks writes | \`CREATE INDEX CONCURRENTLY\` |
| Add a foreign key | Validates every row while blocking writes | \`NOT VALID\`, then \`VALIDATE CONSTRAINT\` |
| Change a column type (e.g. \`int\` to \`bigint\`) | Usually rewrites the table | Expand/contract with a new column |
| Rename or drop a column | Instant, but breaks running code | Expand/contract |

## The migrations, step by step

**Expand:** a nullable column is a metadata change.

~~~sql
-- V12__add_orders_customer_id.sql
ALTER TABLE orders ADD COLUMN customer_id bigint;
~~~

**Backfill in batches.** One \`UPDATE\` over millions of rows holds row locks for its whole run, bloats the table and can lag replicas. Do it in chunks, from a job or a script, not in the startup migration:

~~~sql
UPDATE orders
SET    customer_id = cust_ref
WHERE  id >= :from AND id < :to
  AND  customer_id IS NULL;
~~~

Run it in ranges of a few thousand ids, commit after each, and pause between batches if replicas fall behind. Because the new code already writes both columns, rows created during the backfill are covered.

**Enforce NOT NULL without a long lock.** \`SET NOT NULL\` normally scans the table while holding \`ACCESS EXCLUSIVE\`. Since Postgres 12 it can skip the scan if a valid \`CHECK\` constraint already proves there are no nulls:

~~~sql
-- V13__orders_customer_id_not_null.sql
ALTER TABLE orders
  ADD CONSTRAINT orders_customer_id_not_null
  CHECK (customer_id IS NOT NULL) NOT VALID;          -- brief lock, no scan

ALTER TABLE orders
  VALIDATE CONSTRAINT orders_customer_id_not_null;    -- scans, but reads and writes continue

ALTER TABLE orders ALTER COLUMN customer_id SET NOT NULL;  -- uses the check, no scan
ALTER TABLE orders DROP CONSTRAINT orders_customer_id_not_null;
~~~

Foreign keys work the same way: \`ADD CONSTRAINT ... FOREIGN KEY ... NOT VALID\`, then \`VALIDATE CONSTRAINT\` in a later statement.

**Index concurrently, in its own migration.**

~~~sql
-- V14__index_orders_customer_id.sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_customer_id
  ON orders (customer_id);
~~~

\`CREATE INDEX CONCURRENTLY\` can't run inside a transaction. Flyway recognises it on Postgres and runs that migration outside one, but it won't mix it with transactional statements in the same file, so keep it alone. If it fails partway, it leaves an \`INVALID\` index behind: drop it and run it again.

**Contract, a release later.**

~~~sql
-- V15__drop_orders_cust_ref.sql
ALTER TABLE orders DROP COLUMN cust_ref;
~~~

## The application side

The code changes matter as much as the SQL. During the migrate phase, the entity carries both columns:

~~~java
@Entity
@Table(name = "orders")
class Order {
    @Id Long id;

    @Column(name = "cust_ref")
    Long custRef;          // old column, still written for old pods

    @Column(name = "customer_id")
    Long customerId;       // new column

    Long customerId() {
        return customerId != null ? customerId : custRef;   // fallback until backfill is done
    }

    void assignCustomer(Long id) {
        this.customerId = id;
        this.custRef = id; // dual write, removed in the "switch" release
    }
}
~~~

A few things that bite:

- **Hibernate \`ddl-auto\`.** Keep \`spring.jpa.hibernate.ddl-auto=validate\` or \`none\` in production. Hibernate must never change the schema on its own during a rolling deploy.
- **Several pods migrating at once.** Flyway takes a Postgres advisory lock, so only one pod runs migrations while the others wait. A long migration therefore delays every new pod's startup, and slow startups can trip readiness or liveness probes. Keep startup migrations short and run backfills separately.
- **Rollback is a release, not a down-migration.** With expand/contract you roll back by redeploying the previous version, which still works because the schema supports both. That's much safer than a down-script that drops a column full of new data.

## Checklist

- Every migration works with both the current and the previous app version.
- Rename, retype or drop in separate releases: expand, migrate, switch, contract.
- Set \`lock_timeout\` for migrations and \`idle_in_transaction_session_timeout\` on the database.
- Backfill in small committed batches, outside startup migrations.
- Use \`CREATE INDEX CONCURRENTLY\` in its own migration, and drop any \`INVALID\` index left by a failure.
- Add \`NOT NULL\` and foreign keys via \`NOT VALID\` plus \`VALIDATE CONSTRAINT\`.
- Keep Hibernate's \`ddl-auto\` at \`validate\` or \`none\` in production.
`
},
{
  slug: "timeouts-retries-circuit-breakers-spring-boot",
  title: "One slow dependency shouldn't take you down: timeouts, retries and circuit breakers in Spring Boot",
  dek: "A downstream service doesn't have to be down to hurt you. Slow is worse. Here's how timeouts, retries and a circuit breaker fit together so one bad dependency stays one bad dependency.",
  date: "2026-12-03",
  tags: ["resilience", "spring-boot", "microservices", "performance"],
  body: `
> !tldr Every remote call needs a **timeout**, and it should be shorter than the caller's own deadline. **Retry** only failures that are likely to be temporary, only for idempotent operations, with capped attempts and jittered backoff. Put a **circuit breaker** around the dependency so that when it's clearly failing or slow, you stop calling it and fail fast instead of piling up threads. In Spring Boot, Resilience4j gives you all three, but the defaults and the order they wrap each other matter.

## Slow is worse than down

When a dependency is down, calls fail in milliseconds with "connection refused". Your service returns an error, frees the thread and moves on. That's unpleasant but cheap.

When a dependency is *slow*, every call to it holds a request thread, maybe a database connection, and memory while it waits. If requests keep arriving faster than they finish, Tomcat's thread pool fills up, and now requests that never touch that dependency also wait. A health endpoint that can't get a thread starts failing, the orchestrator restarts the pod, and the remaining pods get even more load. One slow service has become your outage.

The three tools below each handle a different part of this:

| Tool | Answers the question |
|---|---|
| Timeout | How long am I willing to wait for one call? |
| Retry | Is this failure worth trying again? |
| Circuit breaker | Should I even try right now? |

## 1. Timeouts on every remote call

Plenty of HTTP clients will wait far longer than any user will. A missing read timeout is how a slow dependency turns into exhausted threads, so set both timeouts explicitly on every client:

~~~java
@Bean
RestClient paymentsClient(RestClient.Builder builder) {
    var factory = new SimpleClientHttpRequestFactory();
    factory.setConnectTimeout(Duration.ofMillis(500));  // TCP connect
    factory.setReadTimeout(Duration.ofSeconds(2));       // waiting for the response
    return builder
            .baseUrl("https://payments.internal")
            .requestFactory(factory)
            .build();
}
~~~

Pick the numbers from the dependency's real latency, not from a guess: a little above its p99 is a reasonable start. Then check the **budget**. If your own API promises an answer within 3 seconds, a 2-second read timeout retried three times can't fit. The timeout per attempt, multiplied by the attempts, plus the backoff between them, has to stay under the caller's deadline.

> !note Database calls need the same treatment. A short HikariCP \`connectionTimeout\` and a statement timeout on long queries stop the database from becoming the thing you wait on forever.

## 2. Retries, carefully

A retry is a bet that the next attempt will behave differently. That's a good bet for a dropped connection, a 503 from an instance that's restarting, or a timeout on a busy moment. It's a bad bet for a 400, a validation error or a 404: those will fail the same way every time.

Two rules before you retry anything:

1. **Only retry idempotent operations.** A timed-out \`POST /payments\` may have succeeded on the other side. Retrying it without an idempotency key can charge someone twice. (I wrote about [idempotency keys](#/blog/idempotency-keys-pay-once) separately.)
2. **Cap the attempts and add jitter.** Exponential backoff spreads retries out over time; jitter stops thousands of clients from retrying at the same instant.

The multiplication is what bites. If an edge service, a middle service and a backend service each retry 3 times, one user request can become 3 × 3 × 3 = **27** calls on the bottom service, exactly when it's struggling. Retry at one layer, usually the one closest to the user or the one that knows the operation is safe, and let the others fail fast.

## 3. Circuit breakers

A circuit breaker watches the results of recent calls. When too many of them fail, or are too slow, it **opens**: calls are rejected immediately without touching the dependency. After a wait, it goes **half-open** and lets a few trial calls through. If they succeed, it **closes** again; if not, it opens for another round.

:::fig breaker

This does two useful things. Your service stops spending threads on calls that are very likely to fail, and the struggling dependency gets breathing room to recover instead of a steady stream of traffic it can't serve.

## Wiring it up with Resilience4j

Add \`resilience4j-spring-boot3\` along with \`spring-boot-starter-aop\`, then configure one instance per dependency:

~~~yaml
resilience4j:
  circuitbreaker:
    instances:
      payments:
        sliding-window-type: COUNT_BASED
        sliding-window-size: 20
        minimum-number-of-calls: 10
        failure-rate-threshold: 50          # % failed calls that opens the breaker
        slow-call-duration-threshold: 2s
        slow-call-rate-threshold: 50        # % slow calls that also opens it
        wait-duration-in-open-state: 10s
        permitted-number-of-calls-in-half-open-state: 3
  retry:
    instances:
      payments:
        max-attempts: 3                     # includes the first call
        wait-duration: 200ms
        enable-exponential-backoff: true
        exponential-backoff-multiplier: 2
        enable-randomized-wait: true
        retry-exceptions:
          - org.springframework.web.client.ResourceAccessException
          - org.springframework.web.client.HttpServerErrorException
        ignore-exceptions:
          - io.github.resilience4j.circuitbreaker.CallNotPermittedException
~~~

~~~java
@Service
class PaymentStatusClient {

    private final RestClient payments;

    PaymentStatusClient(RestClient paymentsClient) {
        this.payments = paymentsClient;
    }

    @Retry(name = "payments")
    @CircuitBreaker(name = "payments", fallbackMethod = "statusUnknown")
    PaymentStatus status(String paymentId) {
        return payments.get()
                .uri("/payments/{id}/status", paymentId)
                .retrieve()
                .body(PaymentStatus.class);
    }

    private PaymentStatus statusUnknown(String paymentId, Throwable cause) {
        return PaymentStatus.unknown(paymentId);  // caller shows "pending", checks again later
    }
}
~~~

A few details that are easy to get wrong:

- **Order.** By default Resilience4j puts Retry on the outside and the circuit breaker inside it, so each attempt is recorded by the breaker. That's usually what you want. When the breaker is open it throws \`CallNotPermittedException\`, and retrying that is pointless, which is why it's in \`ignore-exceptions\`.
- **What counts as a failure.** By default any exception counts. A 404 for a payment that doesn't exist isn't a sign the service is unhealthy, so either don't throw for it or add it to the breaker's ignored exceptions. Otherwise a burst of bad IDs can open the breaker on a healthy service.
- **\`minimum-number-of-calls\`.** Without it, two failures out of the first three calls after a deploy would be a 66% failure rate. Make the breaker wait for enough calls to mean something.
- **Annotations need a proxy.** Like \`@Transactional\`, these only work when the method is called through the Spring bean, not from another method in the same class.

## Fallbacks: be honest

A fallback is what you return when the call fails or the breaker is open. Good fallbacks are honest about what they know: a cached value with its age, a "pending" status the client can poll, a feature hidden from the page, or a clear 503 with \`Retry-After\` so callers back off.

Bad fallbacks hide the failure: returning an empty list that the caller reads as "no orders", or a default price. If the true answer matters, failing loudly beats being quietly wrong.

## What to watch

Resilience4j publishes Micrometer metrics, so these show up next to your other dashboards:

- \`resilience4j.circuitbreaker.state\`: alert when a breaker stays open, since that means a dependency is unhealthy right now.
- \`resilience4j.circuitbreaker.calls\` by kind (successful, failed, slow, not permitted): a rise in *not permitted* is the breaker doing its job.
- \`resilience4j.retry.calls\`: a jump in "successful with retry" is an early warning before anything actually fails.
- Client latency per dependency, so the timeouts and \`slow-call-duration-threshold\` stay tied to real numbers.

## Checklist

- Set connect and read timeouts on every HTTP client and database pool, and make them fit the caller's deadline.
- Retry only temporary failures and only idempotent operations, with capped attempts and jittered backoff.
- Retry at one layer, not every layer.
- Put a circuit breaker around each dependency, counting slow calls as well as errors.
- Don't retry \`CallNotPermittedException\`, and don't let client errors such as 404s open the breaker.
- Use fallbacks that are honest about what they don't know.
- Alert on open breakers and watch the "successful with retry" rate.
`
},

{
  slug: "hikaricp-connection-pool-sizing",
  title: "More connections, slower service: sizing HikariCP and Postgres for Spring Boot",
  dek: "When an API slows down under load, the first instinct is a bigger connection pool. It's usually the wrong move, and the math for why fits on a napkin.",
  date: "2026-11-28",
  tags: ["postgres", "spring-boot", "performance", "kubernetes"],
  body: `
> !tldr A database can only do a limited amount of work at once: roughly a small multiple of its CPU cores. Past that, extra connections just queue inside Postgres and add contention. Size each pool from **concurrency** (Little's law), keep the **total across all pods** under what the database can actually run, set a short \`connectionTimeout\` so overload fails fast, and keep transactions short. When you have many pods, put PgBouncer in front.

## The symptom

Under load, p99 latency climbs and you start seeing this in the logs:

~~~text
HikariPool-1 - Connection is not available, request timed out after 30000ms
~~~

The pool is exhausted, so the obvious fix is to raise \`maximumPoolSize\` from 10 to 50. Sometimes that helps for a day. Often latency gets *worse*, and the database CPU graph goes from busy to pinned.

## Why more connections can be slower

A Postgres connection is a whole backend process. Every one that is actively running a query competes for the same CPU cores, the same disk, the same locks and the same shared buffers. Once the number of active queries is well past the number of cores, the database spends more time switching between them and waiting on locks than doing work. Throughput stays flat or drops, and every query takes longer.

:::fig pool

A small pool with a short queue *in the application* is usually faster than a huge pool with a long queue *inside the database*. The application queue is cheap; the database queue is contention.

## Size from concurrency, not from traffic

Little's law gives you the number of connections you need busy at once:

> !note **Connections needed ≈ requests per second that hit the DB × average time each request holds a connection.**

If one pod handles 200 requests per second, and each holds a connection for 15 ms, that pod needs about 200 × 0.015 = **3** connections busy on average. Give it headroom for bursts and variance, maybe 2–3x, and a pool of **8–10** is plenty.

The number that matters is how long a connection is *held*, not how long the request takes. A request that spends 300 ms calling another service while holding a connection needs 20 times more connections than one that holds it for 15 ms. That's the next section.

## The real fix is usually shorter transactions

Connections get held longer than you think:

- **\`@Transactional\` around a remote call.** The connection is checked out at the start of the method and returned at the end, including the time spent waiting on an HTTP call or a Kafka send in the middle. Move remote calls outside the transaction.
- **Open Session in View.** Spring Boot enables \`spring.jpa.open-in-view\` by default, which keeps the persistence context, and potentially a connection, open for the whole web request, including view rendering. Turn it off: \`spring.jpa.open-in-view=false\`.
- **N+1 queries.** Fifty small round trips inside one transaction hold the connection fifty times longer than one join or batch fetch.
- **Slow queries.** A missing index turns a 5 ms query into a 500 ms one. That's not a pool problem, but it looks exactly like one.

~~~java
// Holds a DB connection for the whole remote call
@Transactional
public void approve(long loanId) {
    Loan loan = loans.findById(loanId).orElseThrow();
    CreditScore score = bureau.fetchScore(loan.customerId());   // 300 ms over HTTP
    loan.approve(score);
}

// Remote call first, then a short transaction
public void approve(long loanId) {
    long customerId = loans.customerIdOf(loanId);               // short read
    CreditScore score = bureau.fetchScore(customerId);          // no connection held
    approvals.applyScore(loanId, score);                        // @Transactional, a few ms
}
~~~

## A sensible HikariCP config

~~~yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 10          # from Little's law, not a guess
      minimum-idle: 10               # fixed-size pool: no ramp-up under load
      connection-timeout: 3000       # fail fast instead of piling up for 30s
      max-lifetime: 1680000          # 28 min, below any DB/proxy idle cutoff
      leak-detection-threshold: 20000  # log any connection held > 20s
  jpa:
    open-in-view: false
~~~

- **A fixed-size pool** (\`minimum-idle\` = \`maximum-pool-size\`) is what HikariCP's own docs recommend. You avoid the cost of opening connections exactly when traffic spikes.
- **A short \`connection-timeout\`** turns pool exhaustion into a quick, visible error that your retry or circuit breaker can handle, instead of threads stuck for 30 seconds and the whole service seizing up.
- **\`max-lifetime\`** a bit under whatever closes idle connections on the network path: the database, a proxy, or a load balancer.
- **\`leak-detection-threshold\`** logs a stack trace for any connection held too long. It's the fastest way to find the method that holds a connection across a remote call.

## Do the math across all pods

This is where Kubernetes changes the picture. The pool is per pod, but the database sees all of them:

| | Value |
|---|---|
| Pool size per pod | 10 |
| Pods at normal load | 6 |
| Pods at max autoscale | 20 |
| Connections at max | **200** |
| Plus batch jobs, migrations, admin tools | ~20 |

Postgres's default \`max_connections\` is 100. Managed databases such as RDS set it from the instance size, and the number the database can *run efficiently* is lower still. If your autoscaler can multiply pods by three during a spike, it multiplies connections by three exactly when the database is already struggling.

Ways out, roughly in order:

1. **Shrink per-pod pools** once transactions are short. Most services need fewer connections than they're given.
2. **Cap the autoscaler** with the database in mind, not just CPU.
3. **Put PgBouncer in front of Postgres** in transaction pooling mode. Hundreds of client connections then share a small pool of real server connections. Check your driver settings first: transaction pooling doesn't keep session state between transactions, so server-side prepared statements and session-level settings need care.
4. **Send read traffic to replicas** with a separate pool, if your reads can tolerate replica lag.

## What to watch

Spring Boot exposes HikariCP metrics through Micrometer. These four tell you most of the story:

- \`hikaricp.connections.active\`: how many are busy. Close to max for long stretches means connections are held too long, or the pool really is too small.
- \`hikaricp.connections.pending\`: threads waiting for a connection. Any sustained value here is your queue.
- \`hikaricp.connections.usage\`: how long connections are held. This is the "time held" in Little's law, so watch it after every release.
- \`hikaricp.connections.timeout\`: requests that gave up waiting. Alert on this.

On the database side, watch active versus idle sessions in \`pg_stat_activity\`, and lock waits. If the database CPU is pinned while the pool is full, a bigger pool will make it worse, not better.

## Checklist

- Size each pool from requests per second × time a connection is held, plus headroom.
- Keep remote calls out of \`@Transactional\` and turn off \`open-in-view\`.
- Use a fixed-size pool with a short \`connection-timeout\` and leak detection on.
- Multiply pool size by your *maximum* pod count and compare it with what the database can run.
- Use PgBouncer when there are many pods or many services on one database.
- Watch active, pending, usage and timeouts, and re-check after every release.
`
},
{
  slug: "zero-downtime-deploys-spring-boot-kubernetes",
  title: "Zero-downtime deploys: what really happens to in-flight requests when Kubernetes stops your Spring Boot pod",
  dek: "A rolling update is supposed to be invisible. The 502s you see during deploys come from a few seconds of disagreement between the kubelet, the load balancer and your JVM.",
  date: "2026-11-26",
  tags: ["kubernetes", "spring-boot", "aws", "reliability"],
  body: `
> !tldr Turn on \`server.shutdown=graceful\`, give the pod a short \`preStop\` sleep so load balancers stop sending traffic **before** the app stops accepting it, set \`terminationGracePeriodSeconds\` higher than sleep + drain time, and use separate readiness and liveness probes. Then make your Kafka consumers and scheduled jobs shut down cleanly too, because HTTP isn't the only thing in flight.

## The symptom

Every deploy, a handful of requests fail. A few 502s or 503s from the load balancer, a "connection reset" in a client log, maybe a duplicate Kafka message afterwards. Nothing is broken in the new version. The errors happen in the seconds while old pods are going away.

Rolling updates promise zero downtime, and Kubernetes keeps its side of the deal: it starts new pods before stopping old ones. What it doesn't do is coordinate the *order* in which everything else finds out that an old pod is leaving.

## Two things happen at once

When Kubernetes decides to terminate a pod, two independent chains start in parallel:

1. **The kubelet** on the node runs the \`preStop\` hook (if any), then sends \`SIGTERM\` to your container. After \`terminationGracePeriodSeconds\` it sends \`SIGKILL\`.
2. **The control plane** marks the pod as terminating and removes it from the Service's endpoints. kube-proxy on every node, and any external load balancer (an AWS ALB, an ingress controller), then update their routing tables. That takes a few seconds, sometimes more.

:::fig shutdown

If your JVM reacts to \`SIGTERM\` by closing its HTTP port immediately, chain 1 wins the race. The load balancer still thinks the pod is healthy and keeps sending it requests for a few seconds, and they hit a closed port. That's where the 502s come from.

## Step 1: graceful shutdown in Spring Boot

Since Spring Boot 2.3, the embedded server can drain in-flight requests:

~~~yaml
server:
  shutdown: graceful            # stop accepting new requests, finish active ones
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s   # max time to wait for in-flight work
~~~

On \`SIGTERM\`, Tomcat (or Jetty/Undertow/Netty) stops accepting new connections and lets active requests finish, up to the timeout. That fixes requests that were *already* inside the pod. It doesn't fix requests the load balancer is *still sending*, because the server now refuses them.

## Step 2: a preStop sleep

The fix for the race is unglamorous: wait a few seconds before starting shutdown, so routing catches up first.

~~~yaml
spec:
  terminationGracePeriodSeconds: 45
  containers:
    - name: orders
      lifecycle:
        preStop:
          exec:
            command: ["sh", "-c", "sleep 10"]
~~~

During those 10 seconds the pod keeps serving normally, while endpoints are removed and load balancers stop routing to it. Only then does the kubelet send \`SIGTERM\`, and Spring's graceful shutdown drains whatever is left.

> !note Newer Kubernetes versions support a native \`sleep\` action in \`preStop\`, so you don't need a shell in the image. Distroless images without \`sh\` need either that or a small sleep binary.

## Step 3: get the budget right

All of this has to fit inside the grace period, or the kubelet sends \`SIGKILL\` halfway through your drain:

| Phase | Example |
|---|---|
| preStop sleep | 10s |
| Spring drain (\`timeout-per-shutdown-phase\`) | up to 25s |
| Safety margin | 10s |
| **terminationGracePeriodSeconds** | **45s** |

If you're behind an AWS ALB, also check the target group's **deregistration delay**. The default is 300 seconds. The ALB keeps existing connections open to a draining target for that long, which slows deploys but doesn't break them. A value close to your preStop sleep + drain time is usually enough.

## Step 4: readiness and liveness are different questions

Spring Boot Actuator exposes separate probe groups. Use them separately:

~~~yaml
management:
  endpoint:
    health:
      probes:
        enabled: true
  health:
    readiness:
      include: readinessState,db      # "can I take traffic right now?"
    liveness:
      include: livenessState          # "is the process wedged?"
~~~

~~~yaml
readinessProbe:
  httpGet: { path: /actuator/health/readiness, port: 8080 }
  periodSeconds: 5
  failureThreshold: 3
livenessProbe:
  httpGet: { path: /actuator/health/liveness, port: 8080 }
  periodSeconds: 10
  failureThreshold: 6
startupProbe:
  httpGet: { path: /actuator/health/liveness, port: 8080 }
  periodSeconds: 5
  failureThreshold: 30              # up to 150s for a cold JVM to start
~~~

- **Readiness** can include dependencies like the database. If Postgres is down, stop sending this pod traffic, but don't restart it.
- **Liveness** must not include dependencies. If it does, a database blip makes Kubernetes restart every pod at once, and they all come back to the same broken database.
- **Startup probe** keeps liveness from killing a JVM that's still warming up.

When graceful shutdown begins, Spring flips the readiness state to refusing traffic on its own, which helps anything else polling the readiness endpoint.

## Step 5: HTTP isn't the only thing in flight

A pod also does work nobody sends it over HTTP. Each of these needs to stop cleanly within the same grace period:

- **Kafka consumers.** Spring Kafka stops listener containers during shutdown. Make sure the current record finishes and its offset is committed, or the next pod reprocesses it. Your consumers should be idempotent anyway, because a \`SIGKILL\` can always land mid-record.
- **Scheduled jobs.** \`@Scheduled\` tasks are interrupted at shutdown. If a job can't safely stop halfway, make it resumable (a checkpoint row) or hold a short lease so another pod picks it up.
- **Async executors.** Set \`spring.task.execution.shutdown.await-termination=true\` and a sensible \`await-termination-period\`, so queued \`@Async\` work isn't silently dropped.
- **Outbound connections.** Connection pools close at the end. Anything still running after the drain timeout fails, which is another reason not to let the budget run out.

## Step 6: prove it

Don't trust the YAML. Generate steady traffic and roll the deployment:

~~~bash
# terminal 1: constant load, count non-2xx responses
hey -z 120s -q 20 -c 10 https://orders.internal.example/api/health-ish

# terminal 2: trigger a rolling update
kubectl rollout restart deployment/orders
kubectl rollout status deployment/orders
~~~

Zero non-2xx responses across several rollouts is the bar. If you see a few, the preStop sleep is usually too short for your load balancer. If you see a burst at the very end of each pod's life, the grace period is too short for your drain.

## Checklist

- \`server.shutdown=graceful\` with a \`timeout-per-shutdown-phase\` that fits your slowest normal request.
- A \`preStop\` sleep of roughly 5–15 seconds, so routing updates before the app stops accepting traffic.
- \`terminationGracePeriodSeconds\` longer than sleep + drain + margin.
- Separate readiness (may include dependencies) and liveness (never includes dependencies) probes, plus a startup probe for slow JVM starts.
- Kafka consumers, scheduled jobs and async executors shut down within the same budget.
- On an AWS ALB, a deregistration delay that matches your drain time.
- Verified under load with real rollouts, not assumed.
`
},
{
  slug: "transactional-outbox-kafka-spring-boot",
  title: "The dual-write trap: publishing Kafka events reliably with the transactional outbox",
  dek: "Saving to the database and publishing to Kafka looks like two lines of code. It's actually a distributed transaction, and it fails in the gap between them.",
  date: "2026-11-24",
  tags: ["kafka", "spring-boot", "postgres", "distributed-systems"],
  demo: true,
  body: `
> !tldr Never write to your database and publish to Kafka as two separate steps in the request path. Write the business row **and** an "outbox" row in the same database transaction, and let a separate relay publish outbox rows to Kafka. You trade "exactly once" for "at least once, never lost". Make your consumers idempotent and that trade is free.

## Two lines, one bug

Almost every event-driven service has a method that looks like this:

~~~java
@Transactional
public Order placeOrder(PlaceOrder cmd) {
    Order order = orders.save(Order.from(cmd));
    kafka.send("orders.events", order.id(), OrderPlaced.of(order));
    return order;
}
~~~

It reads well and passes every test. But the database and Kafka are two systems, and nothing makes them agree. There are two ways this goes wrong:

- **The publish fails after the commit.** The pod is killed during a deploy, the broker is briefly unreachable, or the send times out. The order exists, but no service downstream ever hears about it. Billing never bills it, the warehouse never ships it.
- **The publish succeeds and the commit fails.** \`kafka.send\` is asynchronous and doesn't join your database transaction. If the transaction rolls back after the send, for example on a constraint violation at flush time, consumers react to an order that doesn't exist.

Swapping the order of the two lines doesn't fix it; it just swaps which failure you get. This is the **dual-write problem**, and it shows up in production precisely when you're busiest: during deploys, broker failovers and traffic spikes.

Try it. Turn on "crash after commit" and place a few orders in each mode:

:::demo outbox

## The pattern

The fix is to stop writing to two systems in the request path. Write to **one**, your database, and move the Kafka publish somewhere that can retry safely.

:::fig outbox

1. In the same transaction as the business change, insert a row into an \`outbox\` table describing the event.
2. Commit. The order and its event now either both exist or neither does, because Postgres guarantees it.
3. A separate **relay** reads unpublished outbox rows, sends them to Kafka, and marks them published.

If the relay crashes after sending but before marking, it sends the row again on restart. That's a duplicate, never a loss. Duplicates are something you already know how to handle.

## The outbox table

~~~sql
CREATE TABLE outbox (
  id             uuid        PRIMARY KEY,
  aggregate_type text        NOT NULL,     -- 'Order'
  aggregate_id   text        NOT NULL,     -- becomes the Kafka key
  event_type     text        NOT NULL,     -- 'OrderPlaced'
  payload        jsonb       NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz
);

CREATE INDEX outbox_unpublished ON outbox (created_at) WHERE published_at IS NULL;
~~~

The partial index keeps the relay's query fast no matter how much history accumulates.

## Writing the event

~~~java
@Transactional
public Order placeOrder(PlaceOrder cmd) {
    Order order = orders.save(Order.from(cmd));
    outbox.save(OutboxEvent.of(
        "Order", order.id().toString(), "OrderPlaced", json(OrderPlaced.of(order))));
    return order;   // no Kafka call here
}
~~~

The request path now talks to exactly one system. It's also faster and no longer fails when Kafka is having a bad minute.

## The relay

~~~java
@Component
@RequiredArgsConstructor
public class OutboxRelay {
    private final JdbcTemplate jdbc;
    private final KafkaTemplate<String, String> kafka;

    @Scheduled(fixedDelay = 500)
    @Transactional
    public void publishBatch() {
        List<OutboxRow> rows = jdbc.query("""
            SELECT id, aggregate_id, event_type, payload FROM outbox
             WHERE published_at IS NULL
             ORDER BY created_at
             LIMIT 100
             FOR UPDATE SKIP LOCKED
            """, OutboxRow.MAPPER);

        for (OutboxRow r : rows) {
            ProducerRecord<String, String> rec =
                new ProducerRecord<>("orders.events", r.aggregateId(), r.payload());
            rec.headers().add("event-id", r.id().toString().getBytes());
            rec.headers().add("event-type", r.eventType().getBytes());
            kafka.send(rec).get(10, TimeUnit.SECONDS);   // wait for the broker ack
        }
        jdbc.batchUpdate("UPDATE outbox SET published_at = now() WHERE id = ?",
            rows, rows.size(), (ps, r) -> ps.setObject(1, r.id()));
    }
}
~~~

A few details carry most of the weight:

- **\`FOR UPDATE SKIP LOCKED\`** lets you run the relay on every pod. Each instance claims a different batch instead of all of them publishing the same rows.
- **Wait for the ack** before marking a row published. Fire-and-forget brings back the exact gap you're closing.
- **Key by aggregate ID**, so all events for one order land on one partition, in order.
- **Send the outbox ID as a header.** It's the idempotency key consumers dedupe on.
- **Producer settings:** \`acks=all\` and \`enable.idempotence=true\`, so broker-side retries don't add duplicates of their own.

> !warn Ordering is per aggregate, not global. If the relay publishes in batches across several pods, events for *different* orders can interleave, which is fine. Events for the *same* order keep their order only if one key always goes to one partition and you never publish a later row for that key before an earlier one fails.

## Polling or CDC?

The relay above polls. The other option is change data capture: a tool like Debezium tails the Postgres write-ahead log and streams outbox inserts to Kafka without any polling query.

| | Polling relay | CDC (e.g. Debezium) |
|---|---|---|
| Moving parts | Just your service | Kafka Connect + connector |
| Latency | Poll interval (sub-second is fine) | Near real time |
| DB load | One indexed query per interval | Reads the WAL, no queries |
| Ops effort | Low | Higher: replication slots, connector upgrades |
| Best when | You're starting out, moderate volume | High volume, many services, a platform team |

Start with polling. It's a hundred lines you fully understand, and the outbox table means you can switch to CDC later without changing a single producer.

## The consumer side

At-least-once delivery means every consumer must tolerate seeing an event twice. The cheapest way is a processed-events table, written in the same transaction as the effect:

~~~java
@KafkaListener(topics = "orders.events", groupId = "billing")
@Transactional
public void on(ConsumerRecord<String, String> rec) {
    UUID eventId = UUID.fromString(new String(rec.headers().lastHeader("event-id").value()));
    if (processed.insertIfAbsent(eventId) == 0) return;   // already handled
    billing.createInvoice(parse(rec.value()));
}
~~~

This is the same idea as idempotency keys on an API: record that you did the work in the same transaction as the work.

## Housekeeping

- **Clean up** published rows on a schedule, for example by deleting rows published more than a few days ago. Or partition the table by day and drop old partitions.
- **Alert on age, not count.** "Oldest unpublished row is older than a minute" catches a stuck relay. A row count doesn't tell you whether things are moving.
- **Keep payloads self-contained.** Put what consumers need in the event, so they don't call back into your service and race your own updates.

## Checklist

- The business change and the outbox insert commit in **one** transaction.
- The request path never calls Kafka directly.
- The relay claims rows with \`SKIP LOCKED\` and marks them only after the broker acks.
- Kafka key = aggregate ID; the event ID travels as a header.
- The producer runs with \`acks=all\` and idempotence on.
- Consumers dedupe on event ID in the same transaction as their effect.
- You alert on the age of the oldest unpublished row.
`
},
{
  slug: "idempotency-keys-pay-once",
  title: "Pay once means once: idempotency keys for money-moving APIs",
  dek: "Retries are not an edge case. In payments and lending they are the normal path, and the API has to be designed so that the second call is boring.",
  date: "2026-11-10",
  tags: ["payments", "api-design", "postgres", "kafka"],
  featured: true,
  body: `
> !tldr The client sends a key, the server stores the key *and the response* in the same transaction as the side effect, and every retry with that key replays the stored response. Everything else is detail — but the details are where duplicate charges come from.

## Why this matters more than it looks

In a lending or BNPL flow, a single user tap can fan out into a lot of network hops: app → gateway → order service → ledger → a partner bank. Every one of those hops can time out *after* the work succeeded. The caller has no way to know, so it retries. Mobile clients retry, load balancers retry, Kafka redelivers, and an engineer replays a failed batch on Monday morning.

If the endpoint that moves money is not idempotent, every one of those retries is a potential second disbursement or a second debit. "Exactly once" is not something the network gives you — you build it at the edges of your system.

:::fig idempotency

## The contract

The client generates a unique \`Idempotency-Key\` (a UUID is fine) per *logical operation* — not per HTTP attempt. The server promises:

1. The first request with a key does the work and records the outcome.
2. Any later request with the same key and the same payload gets the **same response**, without doing the work again.
3. A request with the same key but a **different payload** is rejected with \`422\` — that is a client bug, and silently accepting it hides it.
4. A request that arrives while the first one is still running gets \`409\` (or waits), never a second execution.

## The table

~~~sql
CREATE TABLE idempotency_keys (
  key           text        PRIMARY KEY,
  request_hash  text        NOT NULL,
  status        text        NOT NULL,      -- IN_PROGRESS | COMPLETED
  response_code int,
  response_body jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  locked_until  timestamptz
);
~~~

The primary key does the heavy lifting. Two concurrent requests with the same key race on an \`INSERT\`, and Postgres guarantees exactly one wins.

## The flow in Spring

~~~java
@Transactional
public ApiResponse charge(String key, ChargeRequest req) {
    String hash = Hashing.sha256(req.canonicalJson());

    int inserted = jdbc.update("""
        INSERT INTO idempotency_keys (key, request_hash, status, locked_until)
        VALUES (?, ?, 'IN_PROGRESS', now() + interval '30 seconds')
        ON CONFLICT (key) DO NOTHING
        """, key, hash);

    if (inserted == 0) {
        IdemRecord existing = repo.findForUpdate(key);   // SELECT ... FOR UPDATE
        if (!existing.requestHash().equals(hash)) {
            throw new UnprocessableEntity("Idempotency-Key reused with a different payload");
        }
        if (existing.isCompleted()) {
            return existing.storedResponse();             // replay, do nothing
        }
        throw new Conflict("A request with this key is still in progress");
    }

    // Side effect and the record of it commit together — or not at all.
    Payment p = ledger.debit(req.accountId(), req.amount());
    ApiResponse res = ApiResponse.created(p);
    repo.complete(key, res.code(), res.body());
    return res;
}
~~~

The important line is the comment near the bottom. If the debit and the "I did it" record live in **the same database transaction**, there is no window where one exists without the other.

## When the side effect is not in your database

Usually the interesting step is a call to someone else — a payment gateway, a partner bank. You cannot put their system in your transaction. Three habits make this survivable:

- **Pass your key downstream.** Most serious payment APIs accept an idempotency key. Derive theirs from yours (\`key + ":gateway"\`) so a retry of your request is also a retry of theirs.
- **Record intent before the call.** Write \`PENDING\` with the downstream reference first, then call, then move to \`SUCCEEDED\` / \`FAILED\`. A crash in the middle leaves a row you can find.
- **Treat a timeout as UNKNOWN, not FAILED.** Reconcile it later by asking the downstream for the status of that reference. Marking it failed and letting the user retry is exactly how double charges happen.

> !warn A timeout means "I don't know", not "it didn't happen". Model it as its own state.

## Consumers need it too

Kafka gives you at-least-once delivery by default. A consumer that commits its offset after processing will, at some point, process a message twice — after a rebalance, a crash, or a deploy. The same idea applies: store the event ID in a \`processed_events\` table inside the transaction that applies the effect, and skip duplicates.

~~~java
@KafkaListener(topics = "repayments")
@Transactional
public void on(RepaymentEvent e) {
    if (processed.insertIfAbsent(e.eventId()) == 0) return;   // seen it
    loans.applyRepayment(e.loanId(), e.amount());
}
~~~

## What to expire, and when

Keys do not need to live forever — they need to outlive the longest retry window of any client. A day is common for public APIs; a few days is safer if humans replay batches. Expire with a scheduled delete on \`created_at\`, and keep the downstream reference on the payment row itself so reconciliation does not depend on the key table.

## Checklist

- The key is per logical operation, generated by the client.
- Key + payload hash are checked; mismatches are rejected loudly.
- The effect and the stored response commit in one transaction.
- Downstream calls carry a derived key.
- Timeouts become \`UNKNOWN\` and get reconciled, never auto-failed.
- Consumers dedupe on event ID, not on "it probably won't happen".
`
},
{
  slug: "rate-limiting-redis-token-bucket",
  title: "Rate limiting with Redis: token bucket vs sliding window, with a live demo",
  dek: "Two algorithms, one Lua script each, and a simulator you can poke to see why bursts behave the way they do.",
  date: "2026-10-22",
  tags: ["redis", "rate-limiting", "distributed-systems"],
  demo: true,
  body: `
> !tldr Use a **token bucket** when you want to allow short bursts but cap the average rate. Use a **sliding window** when "no more than N in any 60 seconds" must hold strictly. In Redis, do the check-and-update in one Lua script so it is atomic across all your app instances.

## The problem with a counter

The first rate limiter everyone writes is \`INCR key\` with an \`EXPIRE\` of 60 seconds. It works until someone notices the boundary: a client can send N requests at 00:59 and another N at 01:00 — **2N in two seconds** — and the limiter is happy. Fixed windows are cheap, but they are not what product managers think "100 per minute" means.

## Token bucket, intuitively

Picture a bucket that holds at most \`capacity\` tokens. Tokens drip in at \`refill\` per second. Every request takes one token; if the bucket is empty, the request is rejected. A quiet client builds up a full bucket and can spend it in a burst; a busy client is held to the refill rate.

Try it — crank the traffic past the refill rate and watch the bucket drain, then pause and watch it recover.

:::demo token-bucket

## Token bucket in Redis

You do not need a background job to drip tokens. Store the token count and the timestamp of the last update, and compute the refill lazily on each request.

~~~lua
-- KEYS[1] = bucket key
-- ARGV: capacity, refill_per_sec, now_ms, cost
local cap    = tonumber(ARGV[1])
local rate   = tonumber(ARGV[2])
local now    = tonumber(ARGV[3])
local cost   = tonumber(ARGV[4])

local b      = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1]) or cap
local ts     = tonumber(b[2]) or now

tokens = math.min(cap, tokens + (now - ts) / 1000 * rate)

local allowed = 0
if tokens >= cost then
  tokens  = tokens - cost
  allowed = 1
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate * 1000) + 1000)
return { allowed, math.floor(tokens) }
~~~

Because Redis runs a script atomically, two app instances checking the same key at the same instant cannot both spend the last token.

> !note Pass \`now\` from the app, or use \`redis.call('TIME')\` inside the script. Using Redis time avoids clock skew between app nodes; passing it in keeps the script deterministic for replication. Pick one and be consistent.

## Calling it from Spring

~~~java
@Component
public class RateLimiter {
    private final StringRedisTemplate redis;
    private final RedisScript<List> script =
        RedisScript.of(new ClassPathResource("token_bucket.lua"), List.class);

    public Decision tryAcquire(String clientId, int capacity, double perSec) {
        List<Long> r = redis.execute(script,
            List.of("rl:" + clientId),
            String.valueOf(capacity), String.valueOf(perSec),
            String.valueOf(System.currentTimeMillis()), "1");
        return new Decision(r.get(0) == 1L, r.get(1));
    }
}
~~~

Wire it into a \`OncePerRequestFilter\`, return \`429\` with a \`Retry-After\` header on rejection, and expose \`X-RateLimit-Remaining\` so well-behaved clients can back off before they hit the wall.

## Sliding window log

When the rule really is "at most N in any rolling window", keep a sorted set of request timestamps per client:

~~~lua
-- KEYS[1] = window key; ARGV: limit, window_ms, now_ms, request_id
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, ARGV[3] - ARGV[2])
local count = redis.call('ZCARD', KEYS[1])
if count < tonumber(ARGV[1]) then
  redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0
~~~

It is exact, but memory grows with the limit: a client allowed 10,000 requests per minute costs you up to 10,000 entries. For high limits, the **sliding window counter** — two fixed-window counters weighted by how far you are into the current window — gets you very close for two integers of memory.

## Which one?

| Need | Pick |
|---|---|
| Smooth average, allow bursts | Token bucket |
| Strict "N per rolling window" | Sliding window log |
| Strict-ish, very high limits | Sliding window counter |
| Internal, rough protection only | Fixed window is fine |

## Things that bite in production

- **Key cardinality.** Per-user keys are fine; per-user-per-endpoint-per-IP keys multiply fast. Always set a TTL.
- **Fail open or closed?** If Redis is unreachable, decide deliberately. For abuse protection, failing open with a local in-memory fallback is usually kinder than taking the API down.
- **Hot keys.** One huge tenant on one key lands on one Redis shard. Split by \`tenant:{shard}\` if it shows up in latency.
`
},
{
  slug: "redis-distributed-locks-fencing",
  title: "Distributed locks in Redis: what SET NX PX gets right, and what it can't",
  dek: "A lock with a timeout is a lease, not a lock. The fix for the part that breaks is older than Redis: a fencing token.",
  date: "2026-09-30",
  tags: ["redis", "distributed-systems", "concurrency"],
  body: `
> !tldr \`SET key value NX PX ttl\` plus a compare-and-delete release script is a good **efficiency** lock (stop two workers doing the same job). It is not a **correctness** lock on its own — a paused process can wake up after its lease expired. If correctness matters, have the protected resource reject stale writers using a monotonically increasing fencing token.

## The version that's almost right

~~~bash
SET lock:invoice:42 <random-token> NX PX 30000
~~~

\`NX\` means "only if it does not exist", \`PX\` gives it a 30-second expiry so a crashed holder does not block everyone forever. The random token identifies *who* holds it. Release must check that token, atomically:

~~~lua
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
~~~

Without the check, worker A — whose lock already expired — could delete the lock that worker B now holds. With plain \`GET\` then \`DEL\` from Java, there's a gap between the two calls. The script closes it.

## The part that breaks

:::fig fencing

Worker A takes the lock and then stops — a long GC pause, a VM migration, a slow network. Its 30 seconds run out. Worker B takes the lock and writes. Then A wakes up, still believing it holds the lock, and writes too. Nothing in Redis can stop this, because A's write does not go through Redis.

Any lock with a timeout has this property. The timeout is what makes it safe against crashes, and also what makes it unsafe against pauses.

## Fencing tokens

Give every successful acquisition a number that only goes up — \`INCR lock:invoice:42:fence\` works. The holder passes that number along with every write, and the **resource** keeps the highest number it has seen and rejects anything lower.

~~~sql
UPDATE invoices
   SET status = 'SETTLED', fence = :token
 WHERE id = :id
   AND fence < :token;      -- stale holder updates 0 rows
~~~

Now A's late write carries token 33, the row already has 34 from B, and the update touches zero rows. The database enforces what the lock could only suggest.

## In Java: Redisson or hand-rolled?

Redisson's \`RLock\` gives you a watchdog that keeps extending the lease while the holder's thread is alive — which shrinks the window but doesn't remove it (a fully paused JVM pauses the watchdog too). It's a solid default for "don't run the nightly job twice".

~~~java
RLock lock = redisson.getLock("lock:report:daily");
if (lock.tryLock(0, TimeUnit.SECONDS)) {   // don't wait; someone else has it
    try {
        reportService.generate();
    } finally {
        if (lock.isHeldByCurrentThread()) lock.unlock();
    }
}
~~~

## Do you need a distributed lock at all?

Often the database already has the tool:

- **Row lock:** \`SELECT ... FOR UPDATE\` serialises work on one row inside a transaction.
- **Optimistic locking:** a \`version\` column with JPA \`@Version\` turns a lost update into a clean retry.
- **Unique constraints:** "only one active job per invoice" is a partial unique index, not a lock.
- **Queue partitioning:** send all events for one key to one Kafka partition and only one consumer ever sees them.

> !note Reach for a Redis lock when the work spans systems and you want to avoid duplicate effort. Reach for fencing or the database when a duplicate would be *wrong*, not just wasteful.
`
},
{
  slug: "cache-aside-without-stampede",
  title: "Cache-aside without the stampede",
  dek: "The cache works great until a hot key expires and five hundred requests hit the database at the same millisecond.",
  date: "2026-08-18",
  tags: ["redis", "caching", "spring-boot", "performance"],
  body: `
> !tldr Cache-aside is simple: read the cache, fall back to the DB, write the cache. The three ways it fails are **stampedes** on expiry, **stale data** after writes, and **penetration** by keys that don't exist. Fix them with request coalescing or early refresh, delete-on-write, and negative caching.

## The pattern

~~~java
public Product get(long id) {
    String key = "product:" + id;
    Product cached = cache.get(key);
    if (cached != null) return cached;

    Product fresh = repo.findById(id).orElseThrow();
    cache.set(key, fresh, Duration.ofMinutes(10));
    return fresh;
}
~~~

That's the whole idea, and for most keys it's all you need. The trouble is concentrated in the few keys that matter most.

## Failure 1: the stampede

A popular key expires. Every request in flight sees a miss at the same moment, and every one of them goes to the database with the same query. The database slows down, requests pile up, timeouts start, retries begin — and you've turned a cache expiry into an incident.

:::fig stampede

### Fix A: coalesce inside one instance

Make concurrent misses for the same key share one load. Caffeine does this for you with \`get(key, loader)\` — only one thread runs the loader; the others wait for its result.

~~~java
LoadingCache<Long, Product> local = Caffeine.newBuilder()
    .maximumSize(10_000)
    .expireAfterWrite(Duration.ofSeconds(30))
    .build(id -> loadThroughRedis(id));
~~~

A small local cache in front of Redis also takes a lot of read pressure off Redis itself for the hottest keys.

### Fix B: coalesce across instances

With twenty pods, you can still get twenty loads. A short Redis lock (\`SET NX PX 3000\`) on \`rebuild:product:42\` lets one pod rebuild while the rest briefly serve the stale value or wait a few milliseconds and re-read.

### Fix C: refresh before expiry

Store a soft expiry inside the value. When a read finds it's past the soft expiry but before the hard TTL, it serves the current value *and* kicks off a background refresh. Users never see the miss.

### Fix D: jitter

If you warm ten thousand keys at deploy time with the same TTL, they'll all expire together. Add randomness: \`ttl = base + random(0, base * 0.1)\`.

## Failure 2: stale data after a write

On update, **delete** the key rather than writing the new value into it:

~~~java
@Transactional
public void rename(long id, String name) {
    repo.updateName(id, name);
    TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
        @Override public void afterCommit() { cache.delete("product:" + id); }
    });
}
~~~

Two details in there matter. Deleting avoids a race where two writers set the cache in the opposite order to their DB commits. And doing it **after commit** avoids a reader repopulating the cache with the old row before your transaction lands.

> !note If you need stronger guarantees, drive invalidation from the database change stream (CDC → Kafka → cache delete) so no code path can forget to do it.

## Failure 3: penetration

Requests for IDs that don't exist always miss the cache and always hit the database — whether from a bug or from someone scanning your API. Cache the absence too: store a small sentinel like \`"∅"\` for a short TTL (30–60 seconds). For very large key spaces, a Bloom filter in front tells you "definitely not present" without touching the DB.

## Spring's \`@Cacheable\`

\`@Cacheable(sync = true)\` gives you per-instance coalescing for free and is a great default for read-mostly data. It won't give you soft expiry, after-commit eviction, or negative caching with a separate TTL, so for the handful of hot, frequently-written keys, an explicit cache service like the one above is easier to reason about.

## What to measure

- **Hit ratio per key prefix**, not overall — a 95% total can hide a 20% on the one prefix that matters.
- **DB QPS on cache-backed queries** around TTL boundaries. Sawtooth spikes are stampedes.
- **Cache payload size.** Serialising a 400 KB object on every hit is a latency problem of its own.
`
},
{
  slug: "kafka-retries-dlq-ordering",
  title: "Kafka consumers that survive bad messages: retry topics, DLQs and ordering",
  dek: "One poison message shouldn't stop a partition, and a retry strategy shouldn't quietly reorder a customer's events.",
  date: "2026-07-27",
  tags: ["kafka", "spring-boot", "distributed-systems"],
  body: `
> !tldr Separate **transient** failures (retry with backoff) from **permanent** ones (send straight to a DLQ). Use non-blocking retry topics for throughput, but know they break per-key ordering — if ordering matters, retry in place or park the whole key.

## The default is a trap

A consumer throws on a message. The default behaviour in many setups is to seek back and try again — forever. One malformed record blocks its partition, lag climbs, and every other message on that partition waits behind it. That's a full outage for a slice of your customers caused by one bad payload.

## Classify the failure first

| Failure | Example | What to do |
|---|---|---|
| Transient | DB timeout, downstream 503 | Retry with backoff |
| Permanent | Bad schema, missing required field | DLQ immediately |
| Business | Account closed, limit exceeded | Handle as a normal outcome, not an error |

Retrying a deserialization error five times with exponential backoff just delays the DLQ by a minute and adds noise to your dashboards.

## Non-blocking retries in Spring Kafka

~~~java
@RetryableTopic(
    attempts = "4",
    backoff = @Backoff(delay = 1000, multiplier = 4.0),
    exclude = { DeserializationException.class, ValidationException.class },
    dltTopicSuffix = ".dlt")
@KafkaListener(topics = "loan-events", groupId = "ledger")
public void handle(LoanEvent e) {
    ledger.apply(e);
}

@DltHandler
public void dead(LoanEvent e, @Header(KafkaHeaders.EXCEPTION_MESSAGE) String reason) {
    alerts.parked("loan-events", e.id(), reason);
}
~~~

A failing record moves to \`loan-events-retry-0\`, then \`-retry-1\` and so on, each consumed after its delay. The main topic keeps flowing. Excluded exceptions skip straight to the DLT.

## The ordering cost

Here's the catch. Suppose \`LoanCreated\` for loan 42 fails transiently and moves to a retry topic, then \`LoanRepaid\` for loan 42 arrives and succeeds. You've now applied a repayment to a loan that, as far as the ledger knows, doesn't exist yet.

Non-blocking retries trade **per-key ordering** for **throughput**. That's often fine — independent notifications, analytics events. For state machines it isn't.

Options when order matters:

- **Blocking retry** (\`DefaultErrorHandler\` with a \`FixedBackOff\`) for a small number of quick attempts. The partition pauses, but order is preserved.
- **Park the key.** When a message for key K fails, record K as parked and route every later message for K to the parking topic too, until the head is resolved. More moving parts, but other keys keep flowing.
- **Make consumers tolerant.** Version your events and let the consumer detect "I'm seeing v3 before v2" and defer. This is the most robust and the most work.

## A DLQ is a queue, not a bin

Messages in a DLQ are customer actions that didn't happen. Treat it like an inbox:

- Alert on DLQ growth, not just presence.
- Keep the original headers, the exception, and the source partition/offset with each record.
- Build a replay path — a small admin endpoint or job that republishes selected records to the main topic after a fix. Because your consumers are idempotent (they are, right?), replaying is safe.

## Commit semantics, briefly

With \`enable.auto.commit=false\` and Spring's default \`AckMode.BATCH\`, offsets are committed after the listener returns. Crash in the middle and you'll reprocess — which is exactly why the consumer has to dedupe on event ID. "At-least-once plus idempotent handler" is the boring, reliable combination; reach for Kafka transactions only when you're consuming and producing to Kafka in the same step.
`
}
];
