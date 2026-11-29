import { dlopen, FFIType, linkSymbols, ptr, read } from "bun:ffi";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  AMADEUS_TOAST_REGISTRY_SUBKEY_PREFIX,
  encodeUtf16LeNullTerminatedClean,
  evaluateToastSettingPrecheck,
  formatHresultHex,
  guidToBytesLe,
  IID_ITOAST_NOTIFICATION_FACTORY,
  IID_ITOAST_NOTIFICATION_MANAGER_STATICS,
  IID_IXML_DOCUMENT,
  IID_IXML_DOCUMENT_IO,
  isAutomatedTestEnvironment,
  isBunTestCommandLine,
  isValidToastAumid,
  probePostShowToastSetting,
  resolveToastOutcomeAfterShow,
  type WindowsToastOutcome,
  type WindowsToastWorkerRequest,
  type WindowsToastWorkerResponse,
} from "./win-toast.ts";

const HKEY_CURRENT_USER = 0xffffffff80000001n;
const KEY_QUERY_VALUE = 0x0001;
const KEY_SET_VALUE = 0x0002;
const REG_OPTION_NON_VOLATILE = 0x00000000;
const REG_SZ = 1;

const RO_INIT_MULTITHREADED = 1;
const RPC_E_CHANGED_MODE = -2147417850;

const VTBL_SLOT_QUERY_INTERFACE = 0;
const VTBL_SLOT_RELEASE = 2;
const VTBL_SLOT_XML_LOAD_XML = 6;
const VTBL_SLOT_TOAST_FACTORY_CREATE = 6;
const VTBL_SLOT_TOAST_MANAGER_CREATE_WITH_ID = 7;
const VTBL_SLOT_TOAST_NOTIFIER_SHOW = 6;
const VTBL_SLOT_TOAST_NOTIFIER_GET_SETTING = 8;

function readVtableFunctionPtr(thisAddr: bigint, slot: number): bigint {
  if (thisAddr === 0n) {
    throw new Error("Null COM interface pointer");
  }
  const vtblAddr = read.u64(thisAddr, 0);
  if (vtblAddr === 0n) {
    throw new Error("Null COM vtable pointer");
  }
  const fnAddr = read.u64(vtblAddr, slot * 8);
  if (fnAddr === 0n) {
    throw new Error(`Null COM vtable method at slot ${slot}`);
  }
  return fnAddr;
}

function comRelease(thisAddr: bigint): void {
  if (thisAddr === 0n) return;
  const fnAddr = readVtableFunctionPtr(thisAddr, VTBL_SLOT_RELEASE);
  const lib = linkSymbols({
    release: {
      args: [FFIType.u64],
      returns: FFIType.u32,
      ptr: fnAddr,
    },
  });
  try {
    lib.symbols.release(thisAddr);
  } finally {
    lib.close();
  }
}

function comQueryInterface(
  thisAddr: bigint,
  iidBytes: Uint8Array,
): { readonly hr: number; readonly outPtr: bigint } {
  const out = new BigUint64Array(1);
  const fnAddr = readVtableFunctionPtr(thisAddr, VTBL_SLOT_QUERY_INTERFACE);
  const lib = linkSymbols({
    queryInterface: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
      ptr: fnAddr,
    },
  });
  try {
    const hr = Number(lib.symbols.queryInterface(thisAddr, ptr(iidBytes), ptr(out)));
    return { hr, outPtr: out[0] ?? 0n };
  } finally {
    lib.close();
  }
}

function callVtableU64Arg(thisAddr: bigint, slot: number, arg1: bigint): number {
  const fnAddr = readVtableFunctionPtr(thisAddr, slot);
  const lib = linkSymbols({
    invoke: {
      args: [FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
      ptr: fnAddr,
    },
  });
  try {
    return Number(lib.symbols.invoke(thisAddr, arg1));
  } finally {
    lib.close();
  }
}

function callVtableU64AndOutPtr(
  thisAddr: bigint,
  slot: number,
  arg1: bigint,
): { readonly hr: number; readonly outPtr: bigint } {
  const out = new BigUint64Array(1);
  const fnAddr = readVtableFunctionPtr(thisAddr, slot);
  const lib = linkSymbols({
    invoke: {
      args: [FFIType.u64, FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
      ptr: fnAddr,
    },
  });
  try {
    const hr = Number(lib.symbols.invoke(thisAddr, arg1, ptr(out)));
    return { hr, outPtr: out[0] ?? 0n };
  } finally {
    lib.close();
  }
}

function callVtableOutU32(
  thisAddr: bigint,
  slot: number,
): { readonly hr: number; readonly value: number } {
  const out = new Int32Array([-1]);
  const fnAddr = readVtableFunctionPtr(thisAddr, slot);
  const lib = linkSymbols({
    invoke: {
      args: [FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
      ptr: fnAddr,
    },
  });
  try {
    const hr = Number(lib.symbols.invoke(thisAddr, ptr(out)));
    return { hr, value: out[0] ?? -1 };
  } finally {
    lib.close();
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function ensureHkcuAumidRegistered(request: WindowsToastWorkerRequest): {
  readonly ok: boolean;
  readonly errorCode?: number;
  readonly reason?: string;
} {
  if (!isValidToastAumid(request.aumid)) {
    return { ok: false, reason: "invalid_aumid" };
  }

  const advapi32 = dlopen("advapi32.dll", {
    RegCreateKeyExW: {
      args: [
        FFIType.u64,
        FFIType.ptr,
        FFIType.u32,
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    RegQueryValueExW: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    RegSetValueExW: {
      args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    },
    RegCloseKey: {
      args: [FFIType.u64],
      returns: FFIType.i32,
    },
  });

  let openedKey = 0n;
  try {
    const subKeyBuf = encodeUtf16LeNullTerminatedClean(
      `${AMADEUS_TOAST_REGISTRY_SUBKEY_PREFIX}${request.aumid}`,
    );
    const keyOut = new BigUint64Array(1);
    const createStatus = Number(
      advapi32.symbols.RegCreateKeyExW(
        HKEY_CURRENT_USER,
        ptr(subKeyBuf),
        0,
        null,
        REG_OPTION_NON_VOLATILE,
        KEY_QUERY_VALUE | KEY_SET_VALUE,
        null,
        ptr(keyOut),
        null,
      ),
    );
    openedKey = keyOut[0] ?? 0n;
    if (createStatus !== 0 || openedKey === 0n) {
      return {
        ok: false,
        errorCode: createStatus,
        reason: `reg_create_key_failed:${createStatus}`,
      };
    }

    const writeRegSzIdempotent = (name: string, value: string): number => {
      const nameBuf = encodeUtf16LeNullTerminatedClean(name);
      const valueBuf = encodeUtf16LeNullTerminatedClean(value);
      const typeOut = new Uint32Array(1);
      const sizeOut = new Uint32Array([valueBuf.byteLength]);
      const probeBuf = new Uint8Array(valueBuf.byteLength);
      const queryStatus = Number(
        advapi32.symbols.RegQueryValueExW(
          openedKey,
          ptr(nameBuf),
          null,
          ptr(typeOut),
          ptr(probeBuf),
          ptr(sizeOut),
        ),
      );
      if (
        queryStatus === 0 &&
        typeOut[0] === REG_SZ &&
        sizeOut[0] === valueBuf.byteLength &&
        bytesEqual(probeBuf, valueBuf)
      ) {
        return 0;
      }
      return Number(
        advapi32.symbols.RegSetValueExW(
          openedKey,
          ptr(nameBuf),
          0,
          REG_SZ,
          ptr(valueBuf),
          valueBuf.byteLength,
        ),
      );
    };

    const displayStatus = writeRegSzIdempotent("DisplayName", request.displayName || "Amadeus");
    if (displayStatus !== 0) {
      return {
        ok: false,
        errorCode: displayStatus,
        reason: `reg_set_display_name_failed:${displayStatus}`,
      };
    }

    if (request.iconPath) {
      const normalizedIconPath = path.win32.normalize(request.iconPath);
      if (existsSync(normalizedIconPath)) {
        const iconStatus = writeRegSzIdempotent("IconUri", normalizedIconPath);
        if (iconStatus !== 0) {
          return {
            ok: false,
            errorCode: iconStatus,
            reason: `reg_set_icon_uri_failed:${iconStatus}`,
          };
        }
        if (request.iconBackgroundColor) {
          const bgStatus = writeRegSzIdempotent(
            "IconBackgroundColor",
            request.iconBackgroundColor,
          );
          if (bgStatus !== 0) {
            return {
              ok: false,
              errorCode: bgStatus,
              reason: `reg_set_icon_bg_failed:${bgStatus}`,
            };
          }
        }
      }
    }

    return { ok: true };
  } finally {
    if (openedKey !== 0n) {
      try {
        advapi32.symbols.RegCloseKey(openedKey);
      } catch {
        void 0;
      }
    }
    try {
      advapi32.close();
    } catch {
      void 0;
    }
  }
}

function isCurrentWin32ProcessBunTest(): boolean {
  let kernel32: ReturnType<typeof dlopen> | null = null;
  try {
    const lib = dlopen("kernel32.dll", {
      GetCommandLineW: { args: [], returns: FFIType.u64 },
    });
    kernel32 = lib;
    const cmdPtr = lib.symbols.GetCommandLineW();
    if (cmdPtr === 0n) return false;
    let cmdLine = "";
    for (let i = 0; i < 8192; i += 1) {
      const unit = read.u16(cmdPtr, i * 2);
      if (unit === 0) break;
      cmdLine += String.fromCharCode(unit);
    }
    return isBunTestCommandLine(cmdLine);
  } catch {
    return false;
  } finally {
    try {
      kernel32?.close();
    } catch {
      void 0;
    }
  }
}

function sendWinRtToastSync(request: WindowsToastWorkerRequest): WindowsToastOutcome {
  if (process.platform !== "win32") {
    return { ok: false, reason: "unsupported_platform" };
  }
  if (isAutomatedTestEnvironment(process.env) || isCurrentWin32ProcessBunTest()) {
    return { ok: false, reason: "suppressed_in_test_env" };
  }

  const regResult = ensureHkcuAumidRegistered(request);
  if (!regResult.ok) {
    return {
      ok: false,
      aumid: request.aumid,
      aumidRegistered: false,
      step: "register_aumid",
      ...(regResult.errorCode !== undefined ? { hresult: regResult.errorCode } : {}),
      reason: regResult.reason ?? "register_aumid_failed",
    };
  }

  const combase = dlopen("combase.dll", {
    RoInitialize: { args: [FFIType.u32], returns: FFIType.i32 },
    RoUninitialize: { args: [], returns: FFIType.void },
    WindowsCreateString: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    WindowsDeleteString: { args: [FFIType.u64], returns: FFIType.i32 },
    RoActivateInstance: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    RoGetActivationFactory: {
      args: [FFIType.u64, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
  });

  let roInitialized = false;
  const hstrings: bigint[] = [];
  const comObjects: bigint[] = [];

  const failStep = (step: string, hr: number): WindowsToastOutcome => {
    const hex = formatHresultHex(hr);
    return {
      ok: false,
      aumid: request.aumid,
      aumidRegistered: true,
      step,
      hresult: hr,
      hresultHex: hex,
      reason: `${step}:${hex}`,
    };
  };

  const createHString = (
    text: string,
  ): { readonly ok: true; readonly handle: bigint } | { readonly ok: false; readonly hr: number } => {
    const utf16 = encodeUtf16LeNullTerminatedClean(text);
    const wcharLength = Math.max(0, utf16.byteLength / 2 - 1);
    const out = new BigUint64Array(1);
    const hr = Number(combase.symbols.WindowsCreateString(ptr(utf16), wcharLength, ptr(out)));
    const handle = out[0] ?? 0n;
    if (hr < 0) {
      return { ok: false, hr };
    }
    if (handle !== 0n) {
      hstrings.push(handle);
    }
    return { ok: true, handle };
  };

  try {
    const hrInit = Number(combase.symbols.RoInitialize(RO_INIT_MULTITHREADED));
    if (hrInit === 0 || hrInit === 1) {
      roInitialized = true;
    } else if (hrInit !== RPC_E_CHANGED_MODE) {
      return failStep("ro_initialize", hrInit);
    }

    const hXmlClass = createHString("Windows.Data.Xml.Dom.XmlDocument");
    if (!hXmlClass.ok) {
      return failStep("hstring_xml_class", hXmlClass.hr);
    }

    const xmlInspOut = new BigUint64Array(1);
    const hrActivateXml = Number(
      combase.symbols.RoActivateInstance(hXmlClass.handle, ptr(xmlInspOut)),
    );
    const xmlInsp = xmlInspOut[0] ?? 0n;
    if (hrActivateXml < 0 || xmlInsp === 0n) {
      return failStep("activate_xml_document", hrActivateXml < 0 ? hrActivateXml : -2147467259);
    }
    comObjects.push(xmlInsp);

    const qiXmlIo = comQueryInterface(xmlInsp, guidToBytesLe(IID_IXML_DOCUMENT_IO));
    if (qiXmlIo.hr < 0 || qiXmlIo.outPtr === 0n) {
      return failStep("qi_xml_document_io", qiXmlIo.hr < 0 ? qiXmlIo.hr : -2147467262);
    }
    comObjects.push(qiXmlIo.outPtr);

    const hXmlPayload = createHString(request.xml);
    if (!hXmlPayload.ok) {
      return failStep("hstring_xml_payload", hXmlPayload.hr);
    }

    const hrLoadXml = callVtableU64Arg(qiXmlIo.outPtr, VTBL_SLOT_XML_LOAD_XML, hXmlPayload.handle);
    if (hrLoadXml < 0) {
      return failStep("load_xml", hrLoadXml);
    }

    const qiXmlDoc = comQueryInterface(xmlInsp, guidToBytesLe(IID_IXML_DOCUMENT));
    if (qiXmlDoc.hr < 0 || qiXmlDoc.outPtr === 0n) {
      return failStep("qi_xml_document", qiXmlDoc.hr < 0 ? qiXmlDoc.hr : -2147467262);
    }
    comObjects.push(qiXmlDoc.outPtr);

    const hToastClass = createHString("Windows.UI.Notifications.ToastNotification");
    if (!hToastClass.ok) {
      return failStep("hstring_toast_class", hToastClass.hr);
    }

    const iidToastFactory = guidToBytesLe(IID_ITOAST_NOTIFICATION_FACTORY);
    const toastFactoryOut = new BigUint64Array(1);
    const hrToastFactory = Number(
      combase.symbols.RoGetActivationFactory(
        hToastClass.handle,
        ptr(iidToastFactory),
        ptr(toastFactoryOut),
      ),
    );
    const toastFactory = toastFactoryOut[0] ?? 0n;
    if (hrToastFactory < 0 || toastFactory === 0n) {
      return failStep("get_toast_factory", hrToastFactory < 0 ? hrToastFactory : -2147467259);
    }
    comObjects.push(toastFactory);

    const createdToast = callVtableU64AndOutPtr(
      toastFactory,
      VTBL_SLOT_TOAST_FACTORY_CREATE,
      qiXmlDoc.outPtr,
    );
    if (createdToast.hr < 0 || createdToast.outPtr === 0n) {
      return failStep(
        "create_toast_notification",
        createdToast.hr < 0 ? createdToast.hr : -2147467259,
      );
    }
    comObjects.push(createdToast.outPtr);

    const hManagerClass = createHString("Windows.UI.Notifications.ToastNotificationManager");
    if (!hManagerClass.ok) {
      return failStep("hstring_manager_class", hManagerClass.hr);
    }

    const iidManagerStatics = guidToBytesLe(IID_ITOAST_NOTIFICATION_MANAGER_STATICS);
    const managerOut = new BigUint64Array(1);
    const hrManager = Number(
      combase.symbols.RoGetActivationFactory(
        hManagerClass.handle,
        ptr(iidManagerStatics),
        ptr(managerOut),
      ),
    );
    const managerStatics = managerOut[0] ?? 0n;
    if (hrManager < 0 || managerStatics === 0n) {
      return failStep("get_toast_manager", hrManager < 0 ? hrManager : -2147467259);
    }
    comObjects.push(managerStatics);

    const hAumid = createHString(request.aumid);
    if (!hAumid.ok) {
      return failStep("hstring_aumid", hAumid.hr);
    }

    const createdNotifier = callVtableU64AndOutPtr(
      managerStatics,
      VTBL_SLOT_TOAST_MANAGER_CREATE_WITH_ID,
      hAumid.handle,
    );
    if (createdNotifier.hr < 0 || createdNotifier.outPtr === 0n) {
      return failStep(
        "create_toast_notifier",
        createdNotifier.hr < 0 ? createdNotifier.hr : -2147467259,
      );
    }
    comObjects.push(createdNotifier.outPtr);

    const settingRes = callVtableOutU32(
      createdNotifier.outPtr,
      VTBL_SLOT_TOAST_NOTIFIER_GET_SETTING,
    );
    const precheck = evaluateToastSettingPrecheck(settingRes);
    if (precheck.shouldBlock) {
      return {
        ok: false,
        aumid: request.aumid,
        aumidRegistered: true,
        notificationSetting: precheck.notificationSetting,
        notificationSettingCode: precheck.notificationSettingCode,
        step: precheck.step,
        reason: precheck.reason,
      };
    }

    const hrShow = callVtableU64Arg(
      createdNotifier.outPtr,
      VTBL_SLOT_TOAST_NOTIFIER_SHOW,
      createdToast.outPtr,
    );
    const postShowProbe = probePostShowToastSetting(precheck, hrShow, () =>
      callVtableOutU32(createdNotifier.outPtr, VTBL_SLOT_TOAST_NOTIFIER_GET_SETTING),
    );

    return resolveToastOutcomeAfterShow({
      aumid: request.aumid,
      precheck,
      hrShow,
      ...(postShowProbe?.kind === "result"
        ? { postShowSetting: postShowProbe.result }
        : postShowProbe?.kind === "exception"
          ? { postShowSettingCheckError: postShowProbe.errorMessage }
          : {}),
    });
  } catch (error) {
    return {
      ok: false,
      aumid: request.aumid,
      aumidRegistered: true,
      step: "winrt_exception",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    for (let idx = comObjects.length - 1; idx >= 0; idx -= 1) {
      const obj = comObjects[idx];
      if (obj !== undefined && obj !== 0n) {
        try {
          comRelease(obj);
        } catch {
          void 0;
        }
      }
    }
    comObjects.length = 0;

    for (let idx = hstrings.length - 1; idx >= 0; idx -= 1) {
      const hs = hstrings[idx];
      if (hs !== undefined && hs !== 0n) {
        try {
          combase.symbols.WindowsDeleteString(hs);
        } catch {
          void 0;
        }
      }
    }
    hstrings.length = 0;

    if (roInitialized) {
      try {
        combase.symbols.RoUninitialize();
      } catch {
        void 0;
      }
    }

    try {
      combase.close();
    } catch {
      void 0;
    }
  }
}

declare const self: Worker;

if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.onmessage = (event: MessageEvent<WindowsToastWorkerRequest>) => {
    const req = event.data;
    if (!req) return;
    const outcome = sendWinRtToastSync(req);
    const response: WindowsToastWorkerResponse = { id: req.id, ...outcome };
    self.postMessage(response);
  };
}
