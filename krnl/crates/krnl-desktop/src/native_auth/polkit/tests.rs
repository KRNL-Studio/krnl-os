use super::*;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as SyncMutex};
use tokio::sync::{oneshot, Notify};

type Answer = Result<Reply, CallError>;

#[derive(Default)]
struct Fake {
    replies: SyncMutex<VecDeque<PendingReply>>,
    calls: SyncMutex<Vec<(bool, String)>>,
    cancelled: SyncMutex<Vec<String>>,
    prompted: Notify,
    retiring: Notify,
}

impl Fake {
    fn reply(&self, authorized: bool, challenge: bool, details: &[(&str, &str)]) {
        let details = details.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        self.answer(Ok(Reply { authorized, challenge, details }));
    }

    fn answer(&self, answer: Answer) {
        self.replies.lock().unwrap().push_back(Box::pin(async move { answer }));
    }

    fn defer(&self) -> oneshot::Sender<Answer> {
        let (send, receive) = oneshot::channel();
        self.replies.lock().unwrap().push_back(Box::pin(async move { receive.await.unwrap() }));
        send
    }
}

impl Authority for &Fake {
    async fn start(&self, interactive: bool, id: &str) -> Result<PendingReply, CallError> {
        self.calls.lock().unwrap().push((interactive, id.to_owned()));
        let reply = self.replies.lock().unwrap().pop_front().expect("unexpected check");
        if interactive {
            self.prompted.notify_one();
        }
        Ok(reply)
    }

    async fn cancel(&self, id: &str) {
        self.cancelled.lock().unwrap().push(id.to_owned());
        self.retiring.notify_one();
    }
}

const ID: &str = "attempt-id";
const ADMIN: &[(&str, &str)] = &[("polkit.result", "auth_admin")];

async fn attempt(bus: &Fake) -> Result<Authenticated, VerificationError> {
    verify(&Mutex::new(()), std::future::ready(Ok(bus)), ID, || Ok(())).await
}

#[tokio::test]
async fn only_a_live_fresh_interactive_success_produces_proof() {
    for details in [&[][..], ADMIN] {
        let bus = Fake::default();
        bus.reply(false, true, details);
        bus.reply(true, false, &[]);
        bus.reply(false, true, details);
        assert!(attempt(&bus).await.is_ok());
        assert_eq!(*bus.calls.lock().unwrap(), [(false, "".into()), (true, ID.into()), (false, "".into())]);
        assert!(bus.cancelled.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn implicit_temporary_retained_and_non_admin_preflight_never_prompt() {
    for (authorized, challenge, details) in [
        (true, false, &[][..]),
        (true, false, &[("polkit.temporary_authorization_id", "99")]),
        (true, true, &[]),
        (false, true, &[("polkit.retains_authorization_after_challenge", "1")]),
        (false, true, &[("polkit.result", "auth_self")]),
    ] {
        let bus = Fake::default();
        bus.reply(authorized, challenge, details);
        assert_eq!(attempt(&bus).await.unwrap_err(), VerificationError::Failed);
        assert_eq!(*bus.calls.lock().unwrap(), [(false, "".into())]);
    }
}

#[tokio::test]
async fn missing_policy_has_its_own_refusal_and_unknown_errors_fail_closed() {
    for (error, expected) in [
        (
            CallError::Method {
                name: "org.freedesktop.PolicyKit1.Error.Failed".into(),
                message: format!("Action {ACTION} is not registered"),
            },
            VerificationError::LinuxPolicyMissing,
        ),
        (
            CallError::Method {
                name: "org.freedesktop.PolicyKit1.Error.Failed".into(),
                message: "Unknown action".into(),
            },
            VerificationError::Failed,
        ),
        (CallError::Malformed, VerificationError::Failed),
    ] {
        let bus = Fake::default();
        bus.answer(Err(error));
        assert_eq!(attempt(&bus).await.unwrap_err(), expected);
        assert_eq!(*bus.calls.lock().unwrap(), [(false, "".into())]);
    }
}

#[tokio::test]
async fn missing_bus_or_authority_is_unavailable() {
    let result = verify::<&Fake>(&Mutex::new(()), std::future::ready(Err(CallError::Unavailable)), ID, || Ok(())).await;
    assert_eq!(result.unwrap_err(), VerificationError::Unavailable);
    let bus = Fake::default();
    bus.answer(Err(CallError::Unavailable));
    assert_eq!(attempt(&bus).await.unwrap_err(), VerificationError::Unavailable);
    assert_eq!(*bus.calls.lock().unwrap(), [(false, "".into())]);
}

#[tokio::test]
async fn inactive_session_and_missing_agent_are_unavailable() {
    for agentless in [false, true] {
        let bus = Fake::default();
        bus.reply(false, agentless, if agentless { ADMIN } else { &[] });
        if agentless {
            bus.reply(false, true, ADMIN);
        }
        assert_eq!(attempt(&bus).await.unwrap_err(), VerificationError::LinuxSessionUnavailable);
        assert_eq!(bus.calls.lock().unwrap().len(), if agentless { 2 } else { 1 });
    }
}

#[tokio::test]
async fn denial_dismissal_temporary_and_malformed_interactive_replies_refuse_proof() {
    let outcomes = [
        (false, false, &[][..], VerificationError::Failed),
        (false, false, &[("polkit.dismissed", "true")], VerificationError::Cancelled),
        (true, false, &[("polkit.temporary_authorization_id", "99")], VerificationError::Failed),
        (true, false, &[("polkit.dismissed", "true")], VerificationError::Failed),
        (true, true, &[], VerificationError::Failed),
    ];
    for (authorized, challenge, details, expected) in outcomes {
        let bus = Fake::default();
        bus.reply(false, true, &[]);
        bus.reply(authorized, challenge, details);
        assert_eq!(attempt(&bus).await.unwrap_err(), expected);
        assert_eq!(bus.calls.lock().unwrap().len(), 2);
    }
    let bus = Fake::default();
    bus.reply(false, true, &[]);
    bus.answer(Err(CallError::Malformed));
    assert_eq!(attempt(&bus).await.unwrap_err(), VerificationError::Failed);
}

#[tokio::test]
async fn newly_implicit_authorization_cannot_pass_as_interactive_success() {
    let bus = Fake::default();
    bus.reply(false, true, ADMIN);
    bus.reply(true, false, &[]);
    bus.reply(true, false, &[]);
    assert_eq!(attempt(&bus).await.unwrap_err(), VerificationError::Failed);
    assert_eq!(bus.calls.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn cancellation_and_expiry_cancel_the_same_prompt_and_discard_late_success() {
    for error in [VerificationError::Cancelled, VerificationError::TimedOut] {
        let bus = Fake::default();
        bus.reply(false, true, &[]);
        let late = bus.defer();
        let operation = Mutex::new(());
        let stop = AtomicBool::new(false);
        let live = || if stop.load(Ordering::Acquire) { Err(error) } else { Ok(()) };
        let run = verify(&operation, std::future::ready(Ok(&bus)), ID, live);
        let retire = async {
            bus.prompted.notified().await;
            stop.store(true, Ordering::Release);
            bus.retiring.notified().await;
            assert_eq!(*bus.cancelled.lock().unwrap(), [ID]);
            // A newer API challenge cannot prompt while the original reply is being retired.
            let next = verify(&operation, std::future::ready(Ok(&bus)), "next-id", || Ok(())).await;
            assert_eq!(next.unwrap_err(), VerificationError::Failed);
            late.send(Ok(Reply { authorized: true, challenge: false, details: HashMap::new() })).unwrap();
        };
        let (result, ()) = tokio::join!(run, retire);
        assert_eq!(result.unwrap_err(), error);
        assert_eq!(*bus.calls.lock().unwrap(), [(false, "".into()), (true, ID.into())]);
        bus.reply(false, true, &[]);
        bus.reply(false, false, &[]);
        assert_eq!(
            verify(&operation, std::future::ready(Ok(&bus)), "next-id", || Ok(())).await.unwrap_err(),
            VerificationError::Failed
        );
        assert_eq!(bus.calls.lock().unwrap().last().unwrap(), &(true, "next-id".into()));
    }
}

#[tokio::test]
async fn expiry_wins_if_success_arrives_in_the_same_poll() {
    let bus = Fake::default();
    bus.reply(false, true, &[]);
    let expired = Arc::new(AtomicBool::new(false));
    let in_reply = expired.clone();
    bus.replies.lock().unwrap().push_back(Box::pin(async move {
        in_reply.store(true, Ordering::Release);
        Ok(Reply { authorized: true, challenge: false, details: HashMap::new() })
    }));
    let result = verify(&Mutex::new(()), std::future::ready(Ok(&bus)), ID, || {
        if expired.load(Ordering::Acquire) {
            Err(VerificationError::TimedOut)
        } else {
            Ok(())
        }
    })
    .await;
    assert_eq!(result.unwrap_err(), VerificationError::TimedOut);
    assert_eq!(*bus.cancelled.lock().unwrap(), [ID]);
    assert_eq!(bus.calls.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn a_challenge_that_ended_before_the_worker_started_never_contacts_polkit() {
    let connect = async { panic!("an expired challenge must not contact polkit") };
    let result = verify::<&Fake>(&Mutex::new(()), connect, ID, || Err(VerificationError::TimedOut)).await;
    assert_eq!(result.unwrap_err(), VerificationError::TimedOut);
}
