// Run the unit tests in one process. `node --test` is not used because some
// sandboxed hosts do not allow the test runner to spawn child processes.
import './session-tabs.test.mjs'
import './session-browser.test.mjs'
import './browser-title.test.mjs'
import './lockfile.test.mjs'
import './error-log.test.mjs'
