//! System-bus transport for polkit. All authorization decisions live in the sibling module.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;

use futures_util::StreamExt;
use krnl_api::native_auth::{Authenticated, Challenge, VerificationError, Verifier};
use tokio::sync::Mutex;
use zbus::message::{Message, Type};
use zbus::names::OwnedUniqueName;
use zbus::zvariant::Value;
use zbus::{Connection, MessageStream};

use super::polkit::{self, Authority, CallError, PendingReply, Reply, ACTION};

const SERVICE: &str = "org.freedesktop.PolicyKit1";
const PATH: &str = "/org/freedesktop/PolicyKit1/Authority";
const INTERFACE: &str = "org.freedesktop.PolicyKit1.Authority";
const DRIVER: &str = "org.freedesktop.DBus";
pub(super) static OS_OPERATION: Mutex<()> = Mutex::const_new(());

pub(super) struct Polkit;

impl Verifier for Polkit {
    fn verify(
        &self,
        challenge: Challenge,
    ) -> Pin<Box<dyn Future<Output = Result<Authenticated, VerificationError>> + Send>> {
        Box::pin(async move {
            // Detach cleanup from the HTTP future so dropping it still cancels the system prompt.
            let id = uuid::Uuid::now_v7().to_string();
            tokio::spawn(
                async move { polkit::verify(&OS_OPERATION, SystemBus::connect(), &id, || challenge.check()).await },
            )
            .await
            .unwrap_or(Err(VerificationError::Failed))
        })
    }
}

/// A non-interactive lookup for the installer. This never issues a deletion proof.
pub(super) async fn action_registered() -> Result<bool, VerificationError> {
    let bus = SystemBus::connect().await?;
    let reply = bus.start(false, "").await?.await.map_err(VerificationError::from);
    match reply {
        Ok(_) => Ok(true),
        Err(VerificationError::LinuxPolicyMissing) => Ok(false),
        Err(error) => Err(error),
    }
}

struct SystemBus {
    connection: Connection,
    owner: OwnedUniqueName,
}

impl SystemBus {
    async fn connect() -> Result<Self, CallError> {
        // This system-owned socket avoids a caller-selected DBUS_SYSTEM_BUS_ADDRESS. The private
        // connection gives this attempt its own subject and disconnects even if cancellation stalls.
        let connection = zbus::connection::Builder::address("unix:path=/run/dbus/system_bus_socket")
            .map_err(|_| CallError::Unavailable)?
            .build()
            .await
            .map_err(|_| CallError::Unavailable)?;
        Ok(Self { owner: Self::owner(&connection).await?, connection })
    }

    async fn owner(connection: &Connection) -> Result<OwnedUniqueName, CallError> {
        const BUS_PATH: &str = "/org/freedesktop/DBus";
        let call = || connection.call_method(Some(DRIVER), BUS_PATH, Some(DRIVER), "GetNameOwner", &(SERVICE,));
        let owner = match call().await {
            Err(zbus::Error::MethodError(name, _, _))
                if name.as_str() == "org.freedesktop.DBus.Error.NameHasNoOwner" =>
            {
                connection
                    .call_method(Some(DRIVER), BUS_PATH, Some(DRIVER), "StartServiceByName", &(SERVICE, 0u32))
                    .await
                    .map_err(|_| CallError::Unavailable)?;
                call().await
            }
            result => result,
        }
        .map_err(|_| CallError::Unavailable)?;
        if owner.header().sender().is_none_or(|sender| sender.as_str() != DRIVER) {
            return Err(CallError::Unavailable);
        }
        owner.body().deserialize().map_err(|_| CallError::Malformed)
    }
}

impl Authority for SystemBus {
    async fn start(&self, interactive: bool, id: &str) -> Result<PendingReply, CallError> {
        let sender = self.connection.unique_name().ok_or(CallError::Unavailable)?;
        let subject = ("system-bus-name", HashMap::from([("name", Value::from(sender.as_str()))]));
        let request = Message::method(PATH, "CheckAuthorization")
            .and_then(|builder| builder.destination(self.owner.as_str()))
            .and_then(|builder| builder.interface(INTERFACE))
            .and_then(|builder| {
                builder.build(&(subject, ACTION, HashMap::<&str, &str>::new(), u32::from(interactive), id))
            })
            .map_err(|_| CallError::Malformed)?;
        let serial = request.primary_header().serial_num();
        let owner = self.owner.clone();
        // Subscribe before sending. The reply must match the serial and come from the same
        // bus-authenticated authority for both checks, even if the service restarts mid-attempt.
        let mut messages = MessageStream::from(&self.connection);
        self.connection.send(&request).await.map_err(|_| CallError::Unavailable)?;
        Ok(Box::pin(async move {
            while let Some(message) = messages.next().await {
                let message = message.map_err(|_| CallError::Unavailable)?;
                let header = message.header();
                if header.reply_serial() != Some(serial) {
                    continue;
                }
                match header.sender().map(|name| name.as_str()) {
                    Some(sender) if sender == owner.as_str() => return decode(&message),
                    Some(DRIVER) if message.message_type() == Type::Error => return Err(CallError::Unavailable),
                    _ => {}
                }
            }
            Err(CallError::Unavailable)
        }))
    }

    async fn cancel(&self, id: &str) {
        let _ = self
            .connection
            .call_method(Some(self.owner.as_str()), PATH, Some(INTERFACE), "CancelCheckAuthorization", &(id,))
            .await;
    }
}

fn decode(message: &Message) -> Result<Reply, CallError> {
    match message.message_type() {
        Type::MethodReturn => {
            let ((authorized, challenge, details),) = message.body().deserialize().map_err(|_| CallError::Malformed)?;
            Ok(Reply { authorized, challenge, details })
        }
        Type::Error => {
            let header = message.header();
            let name = header.error_name().ok_or(CallError::Malformed)?.to_string();
            let message = message.body().deserialize().map_err(|_| CallError::Malformed)?;
            Err(CallError::Method { name, message })
        }
        _ => Err(CallError::Malformed),
    }
}

#[cfg(test)]
#[tokio::test]
#[ignore = "requires a container without a system D-Bus socket"]
async fn native_auth_connects_only_to_the_system_bus() {
    assert!(!std::path::Path::new("/run/dbus/system_bus_socket").exists());
    assert!(matches!(SystemBus::connect().await, Err(CallError::Unavailable)));
}
