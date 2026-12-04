'use strict';

const navigationBar = document.querySelector('.navigation');
const currentLink = navigationBar.querySelector('[aria-current="page"]');
const main = document.querySelector('.dashboard');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const storageKey = 'dashboard-navigation';
const easing = 'cubic-bezier(.22, .7, .2, 1)';

function animateArrival() {
  let previous;
  try {
    previous = JSON.parse(sessionStorage.getItem(storageKey));
    sessionStorage.removeItem(storageKey);
  } catch {
    return;
  }
  if (motion.matches || !previous || previous.to !== location.pathname
      || Date.now() - previous.time > 10000) return;

  const links = [...navigationBar.querySelectorAll('a')];
  const from = links.find((link) => new URL(link.href).pathname === previous.from);
  const indicator = currentLink.querySelector('.nav-selection');
  if (!from || !indicator || from === currentLink) return;

  const origin = from.getBoundingClientRect();
  const destination = currentLink.getBoundingClientRect();
  const shift = (origin.left + origin.width / 2) - (destination.left + destination.width / 2);
  if (!shift) return;

  indicator.animate([
    { transform: 'translateX(' + shift + 'px)' },
    { transform: 'translateX(0)' },
  ], { id: 'dashboard-tab-slide', duration: 460, easing });

  const distance = Math.min(42, Math.max(0, (innerWidth - main.offsetWidth) / 2 - 2));
  main.animate([
    { transform: 'translateX(' + (-Math.sign(shift) * distance) + 'px)', opacity: .76 },
    { transform: 'translateX(0)', opacity: 1 },
  ], { id: 'dashboard-page-slide', duration: 380, easing });
}

navigationBar.addEventListener('click', (event) => {
  const link = event.target.closest('a');
  if (!link || link === currentLink || event.defaultPrevented || event.button !== 0
      || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || motion.matches) return;
  const destination = new URL(link.href);
  if (destination.origin !== location.origin || destination.pathname === location.pathname) return;
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({
      from: location.pathname, to: destination.pathname, time: Date.now(),
    }));
  } catch {
    // Navigation still works when storage is disabled.
  }
});

animateArrival();

const disclosureAnimations = new WeakMap();

function animateDashboardDisclosure(panel, expanded, setVisible) {
  const running = disclosureAnimations.get(panel);
  const hidden = panel.hidden || panel.closest('details:not([open])');
  const height = hidden ? 0 : panel.getBoundingClientRect().height;
  const opacity = height ? Number(getComputedStyle(panel).opacity) : 0;
  running?.cancel();
  disclosureAnimations.delete(panel);
  panel.inert = !expanded;

  if (motion.matches || !panel.animate) {
    panel.classList.remove('is-disclosing');
    setVisible(expanded);
    return;
  }
  setVisible(true);
  panel.classList.add('is-disclosing');
  const end = expanded ? panel.getBoundingClientRect().height : 0;
  const animation = panel.animate([
    { height: height + 'px', opacity },
    { height: end + 'px', opacity: expanded ? 1 : 0 },
  ], { id: 'dashboard-disclosure', duration: 300, easing, fill: 'both' });
  disclosureAnimations.set(panel, animation);
  animation.onfinish = () => {
    if (disclosureAnimations.get(panel) !== animation) return;
    disclosureAnimations.delete(panel);
    setVisible(expanded);
    panel.classList.remove('is-disclosing');
    animation.cancel();
  };
}
