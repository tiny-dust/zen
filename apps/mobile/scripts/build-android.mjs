import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const windows = process.platform === 'win32'
const result = spawnSync(windows ? '.\\gradlew.bat' : './gradlew', [':app:assembleDebug', '--console=plain'], {
  cwd: fileURLToPath(new URL('../android/', import.meta.url)),
  shell: windows,
  stdio: 'inherit',
})

if (result.error) console.error(result.error.message)
process.exitCode = result.status ?? 1
