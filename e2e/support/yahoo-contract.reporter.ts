/**
 * Persists a `warn` row to the `logs` table when the live Yahoo contract run fails, so an
 * upstream breakage shows up in the admin Logs page with the exact checks that failed.
 *
 * No-op unless running on GitHub Actions with the Supabase service-role env vars set: the
 * workflow only passes them on scheduled and manual runs, never on pull requests.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { createClient } from '@supabase/supabase-js'
import type {
    FullConfig,
    FullResult,
    Reporter,
    Suite,
    TestCase,
    TestError,
} from '@playwright/test/reporter'

type FailureKind = 'contract' | 'upstream'

type FailedCheck = {
    test: string
    kind: FailureKind
    error: string
    line: number | null
    attempts: number
}

const LOG_PREFIX = 'yahoo-contract'
const MAX_ERROR_LENGTH = 1000
// Playwright prefixes the message with the error class ("HTTPError: ..."), and plain
// "Error: " for a failed `expect`, which carries no information
const ASSERTION_ERROR_PREFIX = /^Error: (?=expect\()/u

function cleanErrorText(error: TestError | undefined): string {
    const raw = error?.message ?? error?.value ?? 'Unknown error'
    const text = stripVTControlCharacters(raw).trim().replace(ASSERTION_ERROR_PREFIX, '')
    return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}...` : text
}

// A failed `expect` means Yahoo changed the payload shape; anything else (HTTP errors,
// yahoo-finance2 validation errors, timeouts) is the package or the API misbehaving.
function classifyFailure(errorText: string): FailureKind {
    return errorText.startsWith('expect(') ? 'contract' : 'upstream'
}

function describeFailure(test: TestCase): FailedCheck {
    const error = test.results.at(-1)?.error
    const errorText = cleanErrorText(error)

    return {
        test: test.title,
        kind: classifyFailure(errorText),
        error: errorText,
        line: error?.location?.line ?? null,
        attempts: test.results.length,
    }
}

function readYahooFinanceVersion(rootDir: string): string | null {
    try {
        const manifestPath = path.join(rootDir, 'node_modules/yahoo-finance2/package.json')
        const manifest: { version?: string } = JSON.parse(readFileSync(manifestPath, 'utf8'))
        return manifest.version ?? null
    } catch {
        return null
    }
}

function getRunUrl(): string | null {
    const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env
    if (!GITHUB_SERVER_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID) return null
    return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
}

export default class YahooContractReporter implements Reporter {
    private rootDir = process.cwd()
    private suite: Suite | undefined
    private globalErrors: string[] = []

    onBegin(config: FullConfig, suite: Suite): void {
        if (config.configFile) this.rootDir = path.dirname(config.configFile)
        this.suite = suite
    }

    onError(error: TestError): void {
        this.globalErrors.push(cleanErrorText(error))
    }

    async onEnd(result: FullResult): Promise<void> {
        if (result.status !== 'failed' && result.status !== 'timedout') return

        const supabaseUrl = process.env.NEXT_SUPABASE_URL
        const serviceRoleKey = process.env.NEXT_SUPABASE_SERVICE_ROLE_KEY
        if (process.env.GITHUB_ACTIONS !== 'true' || !supabaseUrl || !serviceRoleKey) return

        const tests = this.suite?.allTests() ?? []
        const failed = tests
            .filter((test) => test.outcome() === 'unexpected')
            .map((test) => describeFailure(test))
        const flaky = tests.filter((test) => test.outcome() === 'flaky').map((test) => test.title)

        const message =
            failed.length > 0
                ? `${failed.length}/${tests.length} checks failed`
                : `Run ${result.status} without a failed check`

        const supabase = createClient(supabaseUrl, serviceRoleKey, {
            auth: { persistSession: false },
        })

        const { error } = await supabase
            .from('logs')
            .insert({
                level: 'warn',
                prefix: LOG_PREFIX,
                message,
                metadata: {
                    failed,
                    flaky,
                    globalErrors: this.globalErrors,
                    passed: tests.filter((test) => test.outcome() === 'expected').length,
                    total: tests.length,
                    runStatus: result.status,
                    event: process.env.GITHUB_EVENT_NAME ?? null,
                    ref: process.env.GITHUB_REF_NAME ?? null,
                    runUrl: getRunUrl(),
                    yahooFinance2: readYahooFinanceVersion(this.rootDir),
                },
                user_id: null,
            })
            .then(
                (response) => response,
                (cause: unknown) => ({ error: cause })
            )

        // Logging must never change the job outcome, so failures here are only printed.
        if (error) {
            console.error(`[${LOG_PREFIX}] failed to persist the warn log`, error)
            return
        }

        console.log(`[${LOG_PREFIX}] warn log persisted: ${message}`)
    }

    printsToStdio(): boolean {
        return false
    }
}
