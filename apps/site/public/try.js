// The "tick a to-do" demo on the landing page. Nothing here is saved or sent anywhere.
// Without it the page is a still picture of the starting state: the buttons are disabled in the HTML and turned on here.
(() => {
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");

  for (const root of document.querySelectorAll("[data-try]")) {
    const phone = root.dataset.try === "phone";
    const todos = [...root.querySelectorAll(".todo")];
    const stepsEl = root.querySelector("[data-steps]");
    const barEl = root.querySelector("[data-bar]");
    const seenEl = root.querySelector("[data-seen]");
    const replyEl = root.querySelector("[data-reply]");
    const waitingEl = root.querySelector("[data-waiting]");
    const faceEl = root.querySelector("[data-face]");
    const saysEl = root.querySelector("[data-says]");
    const price = todos.find((t) => t.dataset.id === "price");
    let timer = 0;

    const setReplied = (replied) => {
      if (seenEl) seenEl.hidden = !replied;
      if (replyEl) replyEl.hidden = !replied;
      if (waitingEl) waitingEl.hidden = replied;
    };

    const render = () => {
      const done = todos.filter((t) => t.getAttribute("aria-pressed") === "true").length;
      const steps = (phone ? 5 : 4) + done; // phone: the PDF bug is already done, wide: it is a ticked row
      stepsEl.textContent = String(steps);
      barEl.style.setProperty("--p", String((steps / 8) * 100));
    };

    for (const todo of todos) {
      todo.disabled = false;
      todo.addEventListener("click", () => {
        const on = todo.getAttribute("aria-pressed") !== "true";
        todo.setAttribute("aria-pressed", String(on));
        render();
        if (todo !== price) return;
        clearTimeout(timer);
        if (phone) {
          faceEl.textContent = on ? "S" : "C";
          saysEl.textContent = on ? "There it is. Proud of you! 🙌" : "Pick a number by Wednesday?";
          setReplied(on);
        } else if (!on) {
          setReplied(false);
        } else {
          timer = setTimeout(() => setReplied(true), still.matches ? 0 : 450);
        }
      });
    }
    render();
  }
})();
