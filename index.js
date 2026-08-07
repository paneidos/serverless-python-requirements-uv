import { spawn } from 'node:child_process'
import { stat } from 'fs/promises'

export default class ServerlessPythonRequirementsUv {
    constructor(serverless, cliOptions, v3Utils) {
        this.serverless = serverless

        if (v3Utils) {
            this.log = v3Utils.log
            this.progress = v3Utils.progress
            this.writeText = v3Utils.writeText
        } else {
            this.log = {
                info: serverless.cli.log.bind(serverless.cli),
            }
        }

        const updateRequirements = this.updateIfChanged.bind(this)

        this.hooks = {
            'before:package:createDeploymentArtifacts': updateRequirements,
            'before:deploy:function:packageFunction': updateRequirements,
            'before:requirements:install:install': updateRequirements,
        }
    }

    get uvBin() {
        return this.serverless.service?.custom?.pythonRequirements?.uvPath ?? 'uv'
    }

    async updateIfChanged() {
        try {
            const uvLockStat = await stat('uv.lock')
            const reqStat = await stat('requirements.txt')
            if (uvLockStat.mtimeMs > reqStat.mtimeMs) {
                this.log.info('uv.lock has changed since requirements.txt was generated, updating requirements.txt')
            } else {
                return
            }
        } catch(e) {
            // If we can't stat one of the files, just regenerate requirements.txt
            this.log.info('Could not stat uv.lock or requirements.txt, updating requirements.txt')
        }

        await this.convertUvLockToRequirements()
    }

    convertUvLockToRequirements() {
        const uvBin = this.uvBin
        return new Promise((resolve, reject) => {
            const process = spawn(uvBin, ['export', '--no-dev', '--no-emit-project', '--no-emit-workspace', '--output-file', 'requirements.txt'])

            let stderr = ''
            process.stderr.on('data', data => { stderr += data.toString() })

            let exportProgress
            if (this.progress) {
                this.log.info(`Generating requirements.txt from uv.lock`)
                exportProgress = this.progress.get('uv-export')
                exportProgress.update('Exporting requirements')
            }

            process.on('close', (code) => {
                exportProgress && exportProgress.remove()
                if (code !== 0) {
                    if (stderr.includes('command not found')) {
                        reject(new this.serverless.classes.Error(
                            `${uvBin} not found! Install it according to the uv docs.`,
                            'PYTHON_REQUIREMENTS_UV_NOT_FOUND'
                        ))
                    } else {
                        this.log.info(stderr)
                        reject(new this.serverless.classes.Error(
                            `${uvBin} failed.`,
                            'PYTHON_REQUIREMENTS_UV_FAILED'
                        ))
                    }
                }
                resolve()
            })
        })
    }
}
