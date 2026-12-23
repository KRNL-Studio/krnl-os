async function openInvite() {
    const status = document.getElementById("invite-status");
    const invite = window.location.hash.slice(1);
    window.history.replaceState(null, "", "/invite");
    // Only the browser sees the fragment that distinguishes a Team invitation from sign-up.
    const team = invite.startsWith("team-");
    const heading = team ? "Team invitation" : "KRNL Cloud sign-up";
    // Its full stop is an element of its own.
    document.querySelector("h1").firstChild.data = heading;
    document.title = heading + " · KRNL Cloud";
    if (!/^(?:team-)?[A-Za-z0-9_-]{43}$/.test(invite)) {
        status.textContent = team
            ? "Open the full invitation link to continue."
            : "Open the full sign-up link to continue.";
        return;
    }
    status.textContent = team ? "Opening your invitation…" : "Opening your sign-up link…";
    try {
        const response = await fetch("/signup", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ invite }),
        });
        if (!response.ok) throw new Error("Link refused");
        window.location.replace(await response.json());
    } catch {
        status.textContent = team
            ? "Could not open your invitation. Try the original link again."
            : "Could not sign up. Try opening the original link again.";
    }
}

openInvite();
