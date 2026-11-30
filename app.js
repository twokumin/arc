// Main screen navigation
document.addEventListener('DOMContentLoaded', () => {
  const buttons = [...document.querySelectorAll('.nav-item[data-screen]')];
  const screens = [...document.querySelectorAll('.screen[id^="screen-"]')];

  function showScreen(name) {
    const target = document.getElementById(`screen-${name}`);
    if (!target) return;
    screens.forEach((screen) => {
      const active = screen === target;
      screen.classList.toggle('is-active', active);
      screen.setAttribute('aria-hidden', String(!active));
    });
    buttons.forEach((button) => {
      const active = button.dataset.screen === name;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  buttons.forEach((button) => button.addEventListener('click', () => showScreen(button.dataset.screen)));
  showScreen('today');
});
