(function () {
  try {
    var pref = localStorage.getItem('pb-admin-theme') || 'system';
    var dark =
      pref === 'dark' ||
      (pref !== 'light' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#0b1020' : '#102a9a');
  } catch {
    /* theme boot is best-effort before React mounts */
  }
})();
