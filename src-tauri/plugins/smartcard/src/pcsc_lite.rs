//! pcsc-lite of Linux. It is loaded at run time, because the app must start without it.

use std::{
    ffi::{c_char, c_long, c_ulong, c_void, CStr, CString},
    ptr::{null, null_mut},
    sync::{Arc, OnceLock},
};

use super::{Fault, Pcsc};

const SCOPE_USER: c_ulong = 0;
const SHARE_EXCLUSIVE: c_ulong = 1;
const SHARE_SHARED: c_ulong = 2;
const ANY_PROTOCOL: c_ulong = 1 | 2;
const LEAVE_CARD: c_ulong = 0;
const RESET_CARD: c_ulong = 1;
const PRESENT: c_ulong = 0x20;

#[repr(C)]
struct ReaderState {
    reader: *const c_char,
    user_data: *mut c_void,
    current_state: c_ulong,
    event_state: c_ulong,
    atr_size: c_ulong,
    atr: [u8; 33],
}

#[repr(C)]
struct Protocol {
    number: c_ulong,
    size: c_ulong,
}

type Context = c_long;
type Handle = c_long;

struct Library {
    establish: unsafe extern "C" fn(c_ulong, *const c_void, *const c_void, *mut Context) -> c_long,
    release: unsafe extern "C" fn(Context) -> c_long,
    list_readers: unsafe extern "C" fn(Context, *const c_char, *mut c_char, *mut c_ulong) -> c_long,
    status: unsafe extern "C" fn(Context, c_ulong, *mut ReaderState, c_ulong) -> c_long,
    connect: unsafe extern "C" fn(
        Context,
        *const c_char,
        c_ulong,
        c_ulong,
        *mut Handle,
        *mut c_ulong,
    ) -> c_long,
    transmit: unsafe extern "C" fn(
        Handle,
        *const Protocol,
        *const u8,
        c_ulong,
        *mut Protocol,
        *mut u8,
        *mut c_ulong,
    ) -> c_long,
    disconnect: unsafe extern "C" fn(Handle, c_ulong) -> c_long,
    _loaded: libloading::Library,
}

fn library() -> Result<&'static Library, Fault> {
    static LIBRARY: OnceLock<Library> = OnceLock::new();
    if LIBRARY.get().is_none() {
        let loaded = load().map_err(|_| Fault::Off)?;
        let _ = LIBRARY.set(loaded);
    }
    LIBRARY.get().ok_or(Fault::Off)
}

fn load() -> Result<Library, libloading::Error> {
    // SAFETY: the types are those of winscard.h, and the library stays loaded with its functions.
    unsafe {
        let library = libloading::Library::new("libpcsclite.so.1")?;
        Ok(Library {
            establish: *library.get("SCardEstablishContext")?,
            release: *library.get("SCardReleaseContext")?,
            list_readers: *library.get("SCardListReaders")?,
            status: *library.get("SCardGetStatusChange")?,
            connect: *library.get("SCardConnect")?,
            transmit: *library.get("SCardTransmit")?,
            disconnect: *library.get("SCardDisconnect")?,
            _loaded: library,
        })
    }
}

fn check(result: c_long) -> Result<(), Fault> {
    match result as u32 {
        0 => Ok(()),
        // No service, service stopped, and refused by the rules of the system.
        0x8010_001D | 0x8010_001E | 0x8010_006A => Err(Fault::Off),
        0x8010_000B => Err(Fault::Taken),
        _ => Err(Fault::Other),
    }
}

struct Connection {
    library: &'static Library,
    context: Context,
}

impl Drop for Connection {
    fn drop(&mut self) {
        // SAFETY: the context was established and is released once.
        unsafe { (self.library.release)(self.context) };
    }
}

pub struct Native(Arc<Connection>);

pub struct NativeCard {
    connection: Arc<Connection>,
    handle: Handle,
    protocol: c_ulong,
    disposition: c_ulong,
}

impl Drop for NativeCard {
    fn drop(&mut self) {
        // SAFETY: the handle was connected and is disconnected once.
        unsafe { (self.connection.library.disconnect)(self.handle, self.disposition) };
    }
}

pub fn establish() -> Result<Native, Fault> {
    let library = library()?;
    let mut context = 0;
    // SAFETY: the pointers are valid during the call, as in all calls below.
    check(unsafe { (library.establish)(SCOPE_USER, null(), null(), &mut context) })?;
    let connection = Connection { library, context };
    Ok(Native(Arc::new(connection)))
}

impl Pcsc for Native {
    type Card = NativeCard;

    fn readers(&self) -> Result<Vec<CString>, Fault> {
        const NO_READERS: u32 = 0x8010_002E;
        let list = |names: *mut c_char, size: &mut c_ulong| {
            // SAFETY: names is null or has space for size bytes.
            unsafe { (self.0.library.list_readers)(self.0.context, null(), names, size) }
        };
        let mut size = 0;
        let result = list(null_mut(), &mut size);
        if result as u32 == NO_READERS {
            return Ok(Vec::new());
        }
        check(result)?;
        let mut names = vec![0_u8; size as usize];
        check(list(names.as_mut_ptr().cast(), &mut size))?;
        let names = names
            .split(|byte| *byte == 0)
            .filter(|name| !name.is_empty());
        Ok(names.flat_map(CString::new).collect())
    }

    fn has_card(&self, reader: &CStr) -> Result<bool, Fault> {
        let mut state = ReaderState {
            reader: reader.as_ptr(),
            user_data: null_mut(),
            current_state: 0,
            event_state: 0,
            atr_size: 0,
            atr: [0; 33],
        };
        check(unsafe { (self.0.library.status)(self.0.context, 0, &mut state, 1) })?;
        Ok(state.event_state & PRESENT != 0)
    }

    fn connect(&self, reader: &CStr, exclusive: bool) -> Result<NativeCard, Fault> {
        let mode = if exclusive {
            SHARE_EXCLUSIVE
        } else {
            SHARE_SHARED
        };
        let (mut handle, mut protocol) = (0, 0);
        check(unsafe {
            (self.0.library.connect)(
                self.0.context,
                reader.as_ptr(),
                mode,
                ANY_PROTOCOL,
                &mut handle,
                &mut protocol,
            )
        })?;
        Ok(NativeCard {
            connection: self.0.clone(),
            handle,
            protocol,
            disposition: RESET_CARD,
        })
    }

    fn transmit(card: &mut NativeCard, command: &[u8]) -> Result<Vec<u8>, Fault> {
        let protocol = Protocol {
            number: card.protocol,
            size: size_of::<Protocol>() as c_ulong,
        };
        let mut reply = [0; 264];
        let mut size = reply.len() as c_ulong;
        check(unsafe {
            (card.connection.library.transmit)(
                card.handle,
                &protocol,
                command.as_ptr(),
                command.len() as c_ulong,
                null_mut(),
                reply.as_mut_ptr(),
                &mut size,
            )
        })?;
        Ok(reply[..reply.len().min(size as usize)].to_vec())
    }

    fn disconnect(mut card: NativeCard, reset: bool) {
        card.disposition = if reset { RESET_CARD } else { LEAVE_CARD };
    }
}
