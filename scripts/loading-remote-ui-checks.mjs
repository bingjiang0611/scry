// Remote project and directory pickers keep their loading guard while browsing.
export async function exerciseRemotePicker({ read, wait, check, click, screenshot }) {
const menu = `(() => { const trigger = document.querySelector('#loading-projects button[aria-controls]'); return trigger && document.getElementById(trigger.getAttribute('aria-controls')) })()`
await read("window.loadingFixture.configure(400); window.loadingFixture.remote('projects')")
await wait(`(${menu})?.querySelector('.loading-status')`)
check(await read(`(() => { const picker = ${menu}; return picker?.querySelector('.loading-status') && !picker.textContent.includes('这台主机还没有项目') })()`), 'remote pending catalog became empty')
await wait(`(${menu})?.querySelector('.location-project-list [data-remote-project="/remote"]')`)
check(await read(`(() => { const picker = ${menu}; const item = picker?.querySelector('.location-project-list [data-remote-project="/remote"]'); return item?.textContent.includes('Remote fixture') && !picker.textContent.includes('这台主机还没有项目') })()`), 'remote project list lost fixture content or showed empty state')
await screenshot('remote-projects')
await read('window.loadingFixture.closeRemote()')
await read("window.loadingFixture.configure(400); window.loadingFixture.remote('directory')")
await wait("document.querySelector('.remote-directory-modal .skeleton-rows[role=\"status\"]')")
check(await read("document.querySelector('.remote-directory-body').getAttribute('aria-busy')==='true' && document.querySelector('.remote-directory-actions .btn.primary').disabled"), 'directory browsing delayed its authority guard')
await wait("document.querySelector('[data-remote-directory=\"/remote/child\"]')")
await click('[data-remote-directory="/remote/child"]')
await wait("document.querySelector('.remote-directory-modal .skeleton-rows[role=\"status\"]')")
await wait("document.querySelector('.remote-directory-path input').value==='/remote/child' && !document.querySelector('.remote-directory-modal .skeleton-rows[role=\"status\"]')")
await screenshot('remote-directory')
await read('window.loadingFixture.closeRemote()')
  return ['remote-projects', 'remote-directory-navigation']
}
