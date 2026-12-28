// Apply the saved theme before first paint so the page never flashes. Dark by default.
// A file, not an inline script, so the Content-Security-Policy can allow scripts from this server only.
(function () {
  var t = localStorage.getItem("coverage-lab.theme");
  if (t === "light") document.documentElement.dataset.theme = "light";
  else if (t === "system") delete document.documentElement.dataset.theme;
})();
