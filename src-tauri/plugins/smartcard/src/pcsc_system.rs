//! PC/SC of Windows and macOS, which is always installed.

use std::{
    ffi::{CStr, CString},
    time::Duration,
};

use pcsc::{
    Context, Disposition, Error, Protocols, ReaderState, Scope, ShareMode, State, MAX_BUFFER_SIZE,
};

use super::{Fault, Pcsc};

pub struct Native(Context);

pub fn establish() -> Result<Native, Fault> {
    let context = Context::establish(Scope::User).map_err(fault)?;
    Ok(Native(context))
}

fn fault(error: Error) -> Fault {
    match error {
        Error::NoService | Error::ServiceStopped => Fault::Off,
        Error::SharingViolation => Fault::Taken,
        _ => Fault::Other,
    }
}

impl Pcsc for Native {
    type Card = pcsc::Card;

    fn readers(&self) -> Result<Vec<CString>, Fault> {
        self.0.list_readers_owned().map_err(fault)
    }

    fn has_card(&self, reader: &CStr) -> Result<bool, Fault> {
        let mut states = [ReaderState::new(reader, State::UNAWARE)];
        let status = self.0.get_status_change(Duration::ZERO, &mut states);
        status.map_err(fault)?;
        Ok(states[0].event_state().contains(State::PRESENT))
    }

    fn connect(&self, reader: &CStr, exclusive: bool) -> Result<pcsc::Card, Fault> {
        let mode = if exclusive {
            ShareMode::Exclusive
        } else {
            ShareMode::Shared
        };
        self.0.connect(reader, mode, Protocols::ANY).map_err(fault)
    }

    fn transmit(card: &mut pcsc::Card, command: &[u8]) -> Result<Vec<u8>, Fault> {
        let mut reply = [0; MAX_BUFFER_SIZE];
        let reply = card.transmit(command, &mut reply).map_err(fault)?;
        Ok(reply.to_vec())
    }

    fn disconnect(card: pcsc::Card, reset: bool) {
        // A card that is dropped would always be reset.
        let _ = card.disconnect(if reset {
            Disposition::ResetCard
        } else {
            Disposition::LeaveCard
        });
    }
}
