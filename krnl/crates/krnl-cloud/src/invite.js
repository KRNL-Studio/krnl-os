async function openInvite() {
    const status = document.getElementById("invite-status");
    const invite = window.location.hash.slice(1);
    window.history.replaceState(null, "", "/invite");
    if (!/^[A-Za-z0-9_-]{43}$/.test(invite)) {
        status.textContent = "Open the full invitation link to continue.";
        return;
    }
    try {
        const response = await fetch("/signup", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ invite }),
        });
        if (!response.ok) throw new Error("Sign-up refused");
        window.location.replace(await response.json());
    } catch {
        status.textContent = "Could not open the invitation. Try opening the original link again.";
    }
}

openInvite();
