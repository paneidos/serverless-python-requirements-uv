import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
vi.mock('fs/promises', () => ({ stat: vi.fn() }))

const { spawn } = await import('node:child_process')
const { stat } = await import('fs/promises')
const { default: ServerlessPythonRequirementsUv } = await import('./index.js')

class ServerlessError extends Error {
    constructor(message, code) {
        super(message)
        this.code = code
    }
}

const makeServerless = (overrides = {}) => ({
    cli: { log: vi.fn() },
    classes: { Error: ServerlessError },
    ...overrides,
})

const makeV3Utils = () => {
    const exportProgress = { update: vi.fn(), remove: vi.fn() }
    return {
        log: { info: vi.fn() },
        progress: { get: vi.fn(() => exportProgress) },
        writeText: vi.fn(),
        exportProgress,
    }
}

// Stands in for the ChildProcess returned by spawn: captures the handlers
// index.js registers so tests can drive the lifecycle explicitly.
const makeChild = () => {
    const handlers = {}
    return {
        stderr: { on: (event, cb) => { handlers[`stderr:${event}`] = cb } },
        on: (event, cb) => { handlers[event] = cb },
        emitStderr: (text) => handlers['stderr:data'](Buffer.from(text)),
        emitClose: (code) => handlers.close(code),
    }
}

const statOf = (mtimeMs) => ({ mtimeMs })

beforeEach(() => {
    vi.clearAllMocks()
})

describe('constructor', () => {
    it('should register the three packaging hooks when constructed', () => {
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {})

        expect(Object.keys(plugin.hooks)).toEqual([
            'before:package:createDeploymentArtifacts',
            'before:deploy:function:packageFunction',
            'before:requirements:install:install',
        ])
    })

    it('should bind every hook to the same updateIfChanged callback when constructed', () => {
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {})

        const [first, ...rest] = Object.values(plugin.hooks)
        for (const hook of rest) {
            expect(hook).toBe(first)
        }
    })

    it('should take log, progress and writeText from v3Utils when v3Utils is provided', () => {
        const v3Utils = makeV3Utils()

        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {}, v3Utils)

        expect(plugin.log).toBe(v3Utils.log)
        expect(plugin.progress).toBe(v3Utils.progress)
        expect(plugin.writeText).toBe(v3Utils.writeText)
    })

    it('should fall back to serverless.cli.log when v3Utils is absent', () => {
        const serverless = makeServerless()

        const plugin = new ServerlessPythonRequirementsUv(serverless, {})
        plugin.log.info('hello')

        expect(serverless.cli.log).toHaveBeenCalledWith('hello')
        expect(serverless.cli.log.mock.contexts[0]).toBe(serverless.cli)
    })

    it('should leave progress and writeText undefined when v3Utils is absent', () => {
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {})

        expect(plugin.progress).toBeUndefined()
        expect(plugin.writeText).toBeUndefined()
    })
})

describe('uvBin', () => {
    const cases = [
        ['service is missing', {}, 'uv'],
        ['custom is missing', { service: {} }, 'uv'],
        ['pythonRequirements is missing', { service: { custom: {} } }, 'uv'],
        ['uvPath is missing', { service: { custom: { pythonRequirements: {} } } }, 'uv'],
        [
            'uvPath is configured',
            { service: { custom: { pythonRequirements: { uvPath: '/opt/bin/uv' } } } },
            '/opt/bin/uv',
        ],
    ]

    it.each(cases)('should resolve to %s -> the expected binary', (_description, overrides, expected) => {
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(overrides), {})

        expect(plugin.uvBin).toBe(expected)
    })
})

describe('updateIfChanged', () => {
    let serverless
    let plugin

    beforeEach(() => {
        serverless = makeServerless()
        plugin = new ServerlessPythonRequirementsUv(serverless, {})
        vi.spyOn(plugin, 'convertUvLockToRequirements').mockResolvedValue(undefined)
    })

    it('should regenerate requirements.txt when uv.lock is newer', async () => {
        stat.mockResolvedValueOnce(statOf(2000)).mockResolvedValueOnce(statOf(1000))

        await plugin.updateIfChanged()

        expect(stat).toHaveBeenNthCalledWith(1, 'uv.lock')
        expect(stat).toHaveBeenNthCalledWith(2, 'requirements.txt')
        expect(serverless.cli.log).toHaveBeenCalledWith(
            'uv.lock has changed since requirements.txt was generated, updating requirements.txt',
        )
        expect(plugin.convertUvLockToRequirements).toHaveBeenCalledOnce()
    })

    it('should skip regeneration when requirements.txt is newer', async () => {
        stat.mockResolvedValueOnce(statOf(1000)).mockResolvedValueOnce(statOf(2000))

        await plugin.updateIfChanged()

        expect(plugin.convertUvLockToRequirements).not.toHaveBeenCalled()
        expect(serverless.cli.log).not.toHaveBeenCalled()
    })

    it('should skip regeneration when the mtimes are equal', async () => {
        stat.mockResolvedValueOnce(statOf(1000)).mockResolvedValueOnce(statOf(1000))

        await plugin.updateIfChanged()

        expect(plugin.convertUvLockToRequirements).not.toHaveBeenCalled()
    })

    it('should regenerate requirements.txt when uv.lock cannot be stat-ed', async () => {
        stat.mockRejectedValueOnce(new Error('ENOENT'))

        await plugin.updateIfChanged()

        expect(serverless.cli.log).toHaveBeenCalledWith(
            'Could not stat uv.lock or requirements.txt, updating requirements.txt',
        )
        expect(plugin.convertUvLockToRequirements).toHaveBeenCalledOnce()
    })

    it('should regenerate requirements.txt when requirements.txt cannot be stat-ed', async () => {
        stat.mockResolvedValueOnce(statOf(1000)).mockRejectedValueOnce(new Error('ENOENT'))

        await plugin.updateIfChanged()

        expect(serverless.cli.log).toHaveBeenCalledWith(
            'Could not stat uv.lock or requirements.txt, updating requirements.txt',
        )
        expect(plugin.convertUvLockToRequirements).toHaveBeenCalledOnce()
    })
})

describe('convertUvLockToRequirements', () => {
    let child

    beforeEach(() => {
        child = makeChild()
        spawn.mockReturnValue(child)
    })

    it('should export the lockfile with the default uv binary when no uvPath is set', async () => {
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {})

        const result = plugin.convertUvLockToRequirements()
        child.emitClose(0)

        await expect(result).resolves.toBeUndefined()
        expect(spawn).toHaveBeenCalledWith('uv', [
            'export',
            '--no-dev',
            '--no-emit-project',
            '--no-emit-workspace',
            '--output-file',
            'requirements.txt',
        ])
    })

    it('should spawn the configured binary when uvPath is set', async () => {
        const plugin = new ServerlessPythonRequirementsUv(
            makeServerless({
                service: { custom: { pythonRequirements: { uvPath: '/opt/bin/uv' } } },
            }),
            {},
        )

        const result = plugin.convertUvLockToRequirements()
        child.emitClose(0)
        await result

        expect(spawn).toHaveBeenCalledWith('/opt/bin/uv', expect.any(Array))
    })

    it('should reject with PYTHON_REQUIREMENTS_UV_FAILED when uv exits non-zero', async () => {
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {})

        const result = plugin.convertUvLockToRequirements()
        child.emitStderr('error: failed to resolve ')
        child.emitStderr('dependencies')
        child.emitClose(1)

        await expect(result).rejects.toMatchObject({
            code: 'PYTHON_REQUIREMENTS_UV_FAILED',
            message: 'uv failed.',
        })
    })

    it('should log the accumulated stderr when uv exits non-zero', async () => {
        const serverless = makeServerless()
        const plugin = new ServerlessPythonRequirementsUv(serverless, {})

        const result = plugin.convertUvLockToRequirements()
        child.emitStderr('error: failed to resolve ')
        child.emitStderr('dependencies')
        child.emitClose(1)

        await expect(result).rejects.toThrow()
        expect(serverless.cli.log).toHaveBeenCalledWith('error: failed to resolve dependencies')
    })

    it('should reject with PYTHON_REQUIREMENTS_UV_NOT_FOUND when stderr reports a missing binary', async () => {
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {})

        const result = plugin.convertUvLockToRequirements()
        child.emitStderr('uv: command not found')
        child.emitClose(127)

        await expect(result).rejects.toMatchObject({
            code: 'PYTHON_REQUIREMENTS_UV_NOT_FOUND',
            message: 'uv not found! Install it according to the uv docs.',
        })
    })

    it('should drive the progress indicator when v3Utils is available', async () => {
        const v3Utils = makeV3Utils()
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {}, v3Utils)

        const result = plugin.convertUvLockToRequirements()
        child.emitClose(0)
        await result

        expect(v3Utils.log.info).toHaveBeenCalledWith('Generating requirements.txt from uv.lock')
        expect(v3Utils.progress.get).toHaveBeenCalledWith('uv-export')
        expect(v3Utils.exportProgress.update).toHaveBeenCalledWith('Exporting requirements')
        expect(v3Utils.exportProgress.remove).toHaveBeenCalledOnce()
    })

    it('should remove the progress indicator when uv exits non-zero', async () => {
        const v3Utils = makeV3Utils()
        const plugin = new ServerlessPythonRequirementsUv(makeServerless(), {}, v3Utils)

        const result = plugin.convertUvLockToRequirements()
        child.emitClose(1)

        await expect(result).rejects.toThrow()
        expect(v3Utils.exportProgress.remove).toHaveBeenCalledOnce()
    })

    it('should report no progress when v3Utils is absent', async () => {
        const serverless = makeServerless()
        const plugin = new ServerlessPythonRequirementsUv(serverless, {})

        const result = plugin.convertUvLockToRequirements()
        child.emitClose(0)
        await result

        expect(serverless.cli.log).not.toHaveBeenCalled()
    })
})
