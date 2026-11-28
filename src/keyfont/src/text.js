// PDF Text Rendering Module - Main Entry Point
// Orchestrates text rendering while split modules handle parsing and operators.

"use strict";

var textRenderDebug = false;
var lastRenderedCanvas = null;
const TEXT_SUBSYSTEM = "text";
const TEXT_ENGINE_TRACE = (typeof globalThis !== 'undefined' && globalThis.__PDF_ENGINE_TRACE__) ||
  (typeof window !== 'undefined' && window.__PDF_ENGINE_TRACE__) ||
  (function () {
    const trace = {
      events: [],
      add(r) { this.events.push(r); },
      byPage(pageIndex) { return this.events.filter(ev => ev.pageIndex === pageIndex); },
      byObject(objId) { return this.events.filter(ev => ev.objId === objId); },
      bySubsystem(sub) { return this.events.filter(ev => ev.subsystem === sub); }
    };
    if (typeof globalThis !== 'undefined')
      globalThis.__PDF_ENGINE_TRACE__ = trace;
    return trace;
  })();

function pushTextResult(result) {
  try {
    if (TEXT_ENGINE_TRACE && typeof TEXT_ENGINE_TRACE.add === 'function') {
      TEXT_ENGINE_TRACE.add(result);
    }
  } catch (_) { /* ignore trace push errors */ }
  return result;
}

function formatDebugValue(v) {
  if (typeof v === 'string')
    return v;
  try {
    return JSON.stringify(v);
  } catch (_) {
    return String(v);
  }
}

function debugLog(...args) {
  const msg = args.map(formatDebugValue).join(' ');
  if (typeof window !== 'undefined' && typeof window.__pdfAppendDebug === 'function') {
    window.__pdfAppendDebug(`[Text] ${msg}`);
  }
  if (textRenderDebug) {
    try {
      console.log('[text-render]', ...args);
    } catch (_) { /* ignore log errors */ }
  }
}

const MESH_FUNCTION_LUT_GRID = 24;
const MESH_FUNCTION_LUT_RGB = [0,247,8,0,232,23,0,209,46,0,178,77,0,143,112,0,108,147,0,81,174,0,62,193,0,43,212,0,31,224,0,19,236,0,8,247,0,2,253,0,8,247,0,17,238,0,27,228,0,38,217,0,48,207,0,55,200,0,61,194,0,66,189,0,69,186,0,73,182,255,255,255,0,239,16,0,225,30,0,202,53,0,174,82,0,142,114,0,109,146,0,84,171,0,66,189,0,50,205,0,37,218,0,26,229,0,16,239,0,10,245,0,17,239,0,24,232,0,34,222,0,45,211,0,54,202,0,59,196,0,65,191,0,69,187,0,73,183,0,75,180,255,255,255,0,228,27,0,214,42,0,194,61,0,171,85,0,142,114,0,113,142,0,91,165,0,72,183,0,60,195,0,47,208,0,37,218,0,27,228,0,22,234,0,27,228,0,34,222,0,44,211,0,52,203,0,60,196,0,64,191,0,69,186,0,73,183,0,76,180,0,79,177,255,255,255,0,212,43,0,202,54,0,185,70,0,165,90,0,141,115,0,117,139,0,98,157,0,82,174,0,70,185,0,61,195,0,51,205,0,45,210,0,37,219,0,39,216,0,45,210,0,51,205,0,60,195,0,66,189,0,70,185,0,74,181,0,77,178,0,80,176,0,81,174,255,255,255,0,197,58,0,186,69,0,172,83,0,155,100,0,138,117,0,121,135,0,106,150,0,91,164,0,82,174,0,72,183,0,64,191,0,60,195,0,56,199,0,53,202,0,56,200,0,62,194,0,68,187,0,74,182,0,78,177,0,80,175,0,83,173,0,84,172,0,86,170,255,255,255,0,178,77,0,167,88,0,157,99,0,143,113,0,133,122,0,124,131,0,113,143,0,101,154,0,93,162,0,87,168,0,82,174,0,78,177,0,73,182,0,69,186,0,69,187,0,73,183,0,78,178,0,84,172,0,87,169,0,89,167,0,90,166,0,90,166,0,91,165,255,255,255,0,155,100,0,146,110,0,132,123,0,122,133,0,119,137,0,120,135,0,121,135,0,114,141,0,108,148,0,104,151,0,99,157,0,99,157,0,99,157,0,100,155,0,86,170,0,86,170,0,92,164,0,97,158,0,101,154,0,101,155,0,100,156,0,98,157,0,97,158,255,255,255,0,124,131,0,112,143,0,104,152,0,103,152,0,113,143,0,120,135,0,125,131,0,125,130,0,124,131,0,121,135,0,121,135,0,121,134,0,122,133,0,128,128,0,117,138,0,109,147,0,109,146,0,116,140,0,120,135,0,117,139,0,114,142,0,109,146,0,105,150,255,255,255,0,85,170,0,74,181,0,78,177,0,98,157,0,117,139,0,126,130,0,132,124,0,136,119,0,139,117,0,140,116,0,142,114,0,144,111,0,149,106,0,157,99,0,167,89,0,137,119,0,133,123,0,136,119,0,137,119,0,132,124,0,127,128,0,121,134,0,115,141,255,255,255,0,54,201,0,37,219,0,44,211,0,78,177,0,118,138,0,135,121,0,143,112,0,150,106,0,155,101,0,159,96,0,163,92,0,171,85,0,178,78,0,188,67,0,203,52,0,167,89,0,159,96,0,161,94,0,157,99,0,149,107,0,140,116,0,131,125,0,123,132,255,255,255,0,27,228,0,19,236,0,54,201,0,83,172,0,115,140,0,143,112,0,158,97,0,165,90,0,173,83,0,181,75,0,188,67,0,196,60,0,210,46,0,227,28,0,212,43,0,193,63,0,189,66,0,173,82,0,162,93,0,153,102,0,145,110,0,138,118,0,130,126,255,255,255,0,8,247,0,28,227,0,61,194,0,89,167,0,116,139,0,144,111,0,175,80,0,184,71,0,192,64,0,203,53,0,214,42,0,227,28,0,247,8,0,236,19,0,222,34,0,209,46,0,185,70,0,170,85,0,161,95,0,153,102,0,146,109,0,140,115,0,133,122,255,255,255,0,8,247,0,40,215,0,68,188,0,94,161,0,120,135,0,146,109,0,169,86,0,193,62,0,209,46,0,220,35,0,236,19,0,243,12,0,248,8,0,239,16,0,223,32,0,200,55,0,180,75,0,168,88,0,160,95,0,153,103,0,147,109,0,141,114,0,135,120,255,255,255,0,20,235,0,52,203,0,78,178,0,100,155,0,122,133,0,146,110,0,170,86,0,189,67,0,205,50,0,218,37,0,225,30,0,242,13,0,236,19,0,227,28,0,212,43,0,192,64,0,177,78,0,166,90,0,159,97,0,153,103,0,148,108,0,142,114,0,137,118,255,255,255,0,32,223,0,64,192,0,86,170,0,105,151,0,124,132,0,145,111,0,166,89,0,184,72,0,201,55,0,210,45,0,218,37,0,231,25,0,226,29,0,216,39,0,202,53,0,185,70,0,173,83,0,164,91,0,158,97,0,152,103,0,148,107,0,143,112,0,139,117,255,255,255,0,48,207,0,75,180,0,96,160,0,111,145,0,126,130,0,143,112,0,161,95,0,179,77,0,190,66,0,200,55,0,206,49,0,219,36,0,214,42,0,205,50,0,192,64,0,179,77,0,169,87,0,162,94,0,157,99,0,152,103,0,149,106,0,145,110,0,141,114,255,255,255,0,64,191,0,91,164,0,106,150,0,117,139,0,127,129,0,141,115,0,156,99,0,170,85,0,180,75,0,186,70,0,204,51,0,206,49,0,202,54,0,195,61,0,184,72,0,173,82,0,165,90,0,160,95,0,156,100,0,153,103,0,150,106,0,147,109,0,144,112,255,255,255,0,88,167,0,108,148,0,119,137,0,123,132,0,127,129,0,137,119,0,148,108,0,158,97,0,164,91,0,168,87,0,188,67,0,190,66,0,188,67,0,182,73,0,174,81,0,166,89,0,161,95,0,157,99,0,155,101,0,153,103,0,152,104,0,149,106,0,147,108,255,255,255,0,116,139,0,130,126,0,134,122,0,132,124,0,129,127,0,131,125,0,138,118,0,143,112,0,147,109,0,146,109,0,142,113,0,171,84,0,171,84,0,168,87,0,164,92,0,159,96,0,156,100,0,155,101,0,154,101,0,153,102,0,153,103,0,152,104,0,152,104,255,255,255,0,151,104,0,153,102,0,147,108,0,140,116,0,130,126,0,125,131,0,124,131,0,125,130,0,122,134,0,118,138,0,111,144,0,141,114,0,149,106,0,151,105,0,151,105,0,149,107,0,149,106,0,150,105,0,152,103,0,153,102,0,155,101,0,155,100,0,157,99,255,255,255,0,187,68,0,177,79,0,163,92,0,146,109,0,133,123,0,120,135,0,112,144,0,103,153,0,96,159,0,87,168,0,77,178,0,105,150,0,119,136,0,129,127,0,134,122,0,139,117,0,142,113,0,147,109,0,150,106,0,153,103,0,156,99,0,159,96,0,162,93,255,255,255,0,219,36,0,202,54,0,181,74,0,156,99,0,133,122,0,114,141,0,100,156,0,84,171,0,73,183,0,62,193,0,49,206,0,39,216,0,89,166,0,100,156,0,112,143,0,123,132,0,133,123,0,141,115,0,146,109,0,153,103,0,158,98,0,163,93,0,167,89,255,255,255,0,243,12,0,226,30,0,200,56,0,168,88,0,138,117,0,110,145,0,89,166,0,69,186,0,56,200,0,44,212,0,30,225,0,21,234,0,67,188,0,79,176,0,92,163,0,108,148,0,123,133,0,135,121,0,145,111,0,153,102,0,160,96,0,165,91,0,170,85,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255,255];
const TRANSPARENCY_GROUP_LUT_GRID = 64;
const TRANSPARENCY_GROUP_LUT_RGB_BASE64 = "////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////paWlpaWl////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAoCtMmyRHlh9Ckhk+jxM6iw02iAkzhQYvcQIn////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////iTZKrj9bqTdVozFQnypLmiNGlRxBkRc9jhE5igw1hwcygwUvgQMsfwEqAAAA////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vVVrt01lsURfrD1YpjZToi5OnShKmSFElBtAkBY8jRA4iQs0hgYygwQugAIsfgEqfAAopaWl////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////yGR2wVxvu1JptUpjsEJdqztXpTNSoCxNnCZHlh9Dkxk/jxM6iw43iAkzhQYxggMtgAIrfgEpfAAoegAl////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////0nWDy2t7xmJ0v1luuVBntEdhr0BcqThVozJQnypLmiNGlR5Ckhg+jhI5igw2hwczgwUvgQMtfwEqfgEpewAmegAl////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////9PT0AAAA7cFj7cVq7shw78t3EkkSGlcDIWUMKXMcLX0mM4IqNoYtOIsuOo0xPJAxP5IyQJMymSFElBtAkBY8jRA4iQs1hgYygwQugAIsfwEqfAAoewAmegAl0tLS////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////UT4Z6rdM6rlS67xX7L5e7cFj7cVq7shw78t3DUIXFVEIHF4HJG0XKXciLnwlM4EpNIUqN4gsOYouPIwvPY8vPo8vPZAuP5EtPpAsiw43iAo0hQYxggMtgAIrfgEpfAAoegAmegAlWVlZ////////////////////////////////////////////////////////////////////////////////////////////////////////1aA16LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVq7shwACwsBzsdEUkOF1cCH2URJXAbK3UgLnokMH8mM4IoNYUpN4crOYkrO4oqOowrO4wqO4soPIooO4kkOoYiC2MNgQMtfwErfgEpewAmegAleQAkAAAA////////////////////////////////////////////////////////////////////////////////////////////56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVq7shwBCMyAzMjDEITE1EDG18MIWkXJm8cKnQgLHkiL3wkMYAlNIIoNYUoOIUnN4cnOYgnOYglOYYkOYUiOIQgNoIdNX4aMnkWfwEqfAAoewAmegAleQAk9PT0////////////////////////////////////////////////////////////////////////////////5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqBC0yCB82AywoBzsZDkoJF1gHHGMSImgWJ24bKHMdK3cgLnohMH0jMn8kNYEkNIMkNoMjNYMjN4IiNYIgNoEeNH4bMnwXMXgULnIQLGoMfAAoewAmegAleQAk////////////////////////////////////////////////////////////////////////AAAA56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqATkrBSwuCCMvAjMfCEIPEVABF1wMHWERImgVJGwYJnAbKXQcLHYfLnofMHwgMX4gM38gMn8gM34fM34cMn0cMnsZMHkVLnUTLHEOKmkKJ2MFbQglegAlegAleQAk////////////////////////////////////////////////////////////////5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqBEQkATcnBikrAyolBDsUDEkEE1UHGFsMHWEQIGYUImoXJW8YKHEbKnUcLHYbLnkdL3odL3obMHocMHoZMHgYMHcXLnYTLHQQK3AMKWkJJmMEI1wBIFQHegAleQAkeQAk////////////////////////////////////////////////////////5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjDV4YCFAcBEIgAjYjBSkmAjMaB0IKDU0BFFQGGFkLG14OHWQSIWcTJGsWJm4XKXEXKXMZLHUZLHUYLXUYLHUWLXUVLHQTK3IQKnAOKG4JJ2cHJWICIVwDH1QJGk0OegAleQAkAAAA////////////////////////////////////////////////5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjEWkRDFsVCE0ZAUEcAjUfBiogAjoQCUYED00BE1MGFlgJGl4MHGIPIGQSImkTJWsTJW4UKW8VKXAVKnEVKnITK3ATKm8RKW8OKG0LJmsIJWUEI2EBH1sEHVMKGk0QFkQWegAleQAk////////////////////////////////////////////5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjFnQKEWYPC1gSBUwVAkAZBDMbAzIVBD8KCkYED0wBEVIEFVYHGVwJHF8NHmIPIWUPImkQJGsRJGwRJ2sRJ20PJ20QJ2wOJ2sLJWoJJGgGI2QDIl8BHloFHFMLGUwRFUQXEDwdeQAkeQAk////////////////////////////////////5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjG4EDFXMHEGUKClgOBUwRAT8TBDIWATYQBT4LCkUFDUoCEE8CFFQEGFgIGVwKHV8LHWIMIGUNIWYNJGYOI2gMJGcLI2cLJGcII2UGIWQDIWAAH14EHFkHG1INFkwSFEQZDzweBzMleQAkAAAA////////////////////////////////5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjII0FGX4AFHADDWQHClYKBEoMAT4PBy8WATYQBT0LCEMHC0kDD00BE1IDFVYGGFkGGl0IHF8JHWEJH2EKIGMIIWMIIGIIIGIFIGIDH2EBH10CHVoGGlcKGVEOFUsTEkMaDjwgCjQkegAleQAk////////////////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eLKcQJJkMHooHGXwEEW4ADmEDCFUGA0kIAzoPBS4WADYQBDwNB0IJC0cGD0sCElABFFMCFlcDGVoFGVwFHFwFHF4FHl4FHV4EHl8CHl0AHFwDHFkEG1gIGFYMGE8QFEoVEUMbDDshCTQlBCsleQAkXQAb////////////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68VKqYUJJcPHYgLF3sIEm4EDGECB1UAAEUIBTAVBS0XAjQTAjoOBkALCkQIDUgFEEwDEVABFFQAFVUAGFcBGFgBGVkBGloAGlkCGlkDGlkGGVUIGVMKFlIOFU4TEkkWD0IdCzsiCDQnAysmegAleQAk////////////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68WL7IcKKIWIpQTG4YPFnkLEG0JDF8HBFABAjwOCicbCC0YAzMUATkRBj0NCEIKDEUJDkoGEE0EEVAEFFEDFVMEFlMCF1QDF1UFF1QHFlQIF1EKFVAMFE8QE0oVEEcZDkEeCjojBjMoAisoewAmegAleQAk////////////////AAAA5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68WL7McLa8dJ6AaIJIWGoUSFHcQDmoOCFsGAkcHBjMVDCQeCCwZBDIWATYSAzsPBz8OCUQMDUcJDUkIEEsHEU0IEk8HE1AGFFAJFFAKE1ALE00NE0wQEUsSEUcXDkQbCz8gCTklBTMqACopewAmegAleQAk////////////////AAAA5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68XL7MdMLYiLK0iJZ8eIJIaGYQXFHcVDGcOBVMAAj8NCyobDSIgCSocBS4YATQVAjgTBD0RCEEOCEMNDEULDUcMDkkLD0oKEUsMEEsNEEsQEEkQEEgTDkYWD0MZDEEdCT0jBzgmAzIrASoqfAEoewAmegAlFQAG////////////bm5u5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68XL7MdMLYjMbkpKqwlJZ0iHZAeGIIcEHMVCV4HAkkGBzYUECAiDSIiCScdBi0aAjEYATYWAzoTBD0RCD8QCUIQC0MPC0UPDEUQDUYRDUcTDkQUDUQWDEMYC0AdCj8fCDolBDYpAjEtAikrfgEqfAAoewAmegAl////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL68XL7MeMLYjMbkqL7csKakpIpslHI4jFH4cDWgOBlQBA0ENDSwbExooDiAjDCYgByoeBTAbATMYATcXAzkUBTsUBz4TCD8TCUEVCUIUCkIWC0AXCkAYCD8bCTwfBjshBjcnAzMrAS8uAygtgAIrfgEpewAoegAl////////////////5aMe5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5eL64YL7MeMLYkMbkqMb0wL7cwKKkuIZsrGoojEXUWCmAIAE0FCDgUESIjFBcpEB4mDCMjCiggBiweBC8cADIZADUZAjgYAzkXBTsZBTwZBT0aBzobBzsdBTseBjgiBDYlAjMqADAtAy0xBScvgQMsfwEqfAEpewAmegAl////////////4aAd5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IfMLYkMbkqMb0xM8E3LLU1JqYyHpYqFoEdDmwPBFgCBEINDS0cFRYqFhcrERwpDyEmCiYjCSghBSsfAy8eAjEcATMcATUdAjcdAjcdBDYeBDYgAjYiAjMlATMoADAtAywvBSkzWwkxgwQugAIsfgEqfAAoewAm////////////////5aMe5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IfMLYkMbkrMb0xM8E4McA9K7I5I6EyGowkEncWCGMJAE0GCjgVEiIjGg4xFhQvExorDx8oDiImCiUkCCkkBSshBS0gAzAhAjEhAjIiATAiATEjATIlADAoAS4qAisvBSkyByc1iAkzhQYxggMtgAIrfgEpewAoxMTE////////////AAAA5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IfMLUlMbkrMb0yM8E4M8U/MMBBKK86IJkrF4MeDG8QBFkCBUQODi4cFxkrGws1GRIxFRcuEhosDx4pDSEpCiUnCSclBykmBislBi0mBCsnBCwnBCwpBCosBSouBSgyByU1jhE5igw1hwczgwUvgQMtfwEqfgEpewAm////////////////5aQg5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IgMLUlMbgsMb0yM8E4M8VANMlHLbtAJaQzG48lEXsXCGUJAU8HCzkVEyMkHAw1HQo3GRA0FxQxExcuERsuDh0rDiEpDCMqCiUpCiYqCCYqBycrBycsByYvCCUyCSM1CiE4kBY8jRA4iQs1hgYygwQugAIsfwEqfAAo////////////////////5aQh5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IgMLUlMbgsMb0yM8E5M8VANMlIMsZIKbA6IJstFYYeDHAQAlsABkMOEC4dGRguIwM9Hwg5HAw3GBA0FRQzExcwERsvEB0uDx8uDSEuDCAuCyIvDCIwCiEzCyE1DB44lh9Dkxk/jxM6iw43iAo0hQYxggMtgAIrfgEp////////////////////////5qQj5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFjL7IgMLUmMbgsMbwzM8E5M8VBNMlIM8pKL75CJag0G5MmEH0XB2YIA08GDDoWFCQmHw82JAFAIQQ9HAg6Gw05GBA2FhM0FBY1EhgzEhozEBozDxs0EB01Dhw2Dhs4nypLmiNGlR5Ckhg+jhI5ig02hwkzhQUvgQMtfwErAAAA////////////////////////5qYl5qcm56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqMLUmMbgtMbwzM8A6M8VBNMlIM8pLMsZHKrQ7IJ8tFYgeDHIPAlsACEUPES8fHBkvIwI+JgRDIgE/IAY+HAk7Gww5GA85FxI3FhQ3FBU3ExY4Exg5NgJCqDZUoi5PnShKmSFElBtAkRY9jBE4iQs1hgYygwQugQIsfwEq////////////////////////////////56gp5qks56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqMLUmMbgtMbwzM8A6M8VBNMlJM8pLMsZIMMFEJa01G5UnEH8WB2cIBFIHDTsYFyUnIA82KglHKAdFJQJEIgJBHwU/Hgg/HAs9Gw48GA48FxA8tkxksUNeqzxYpTRSoS1NnCdJmCBDkxo/kBQ8iw43iAo0hgYxggMugAIr////////////////////////////////////AAAA56ow56wy6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqMLUmMbgtMbw0M8A6M8RCNMlJM8pMMsZIMMJEKrg8H6EuFYodC3MPAF0ACUUREzAgHBowJgNALBBLKglJJwVGJAJEIgJEIARCHghCx2N1wFtuulFotElir0FcqjlWpDJRnytMmyRGlx5Ckhg+jxI5ig02hwkzhQUvgQMt////////////////////////////////////////////Y0oV6K026a866LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVqMLUnMbgtMbw0M8A7M8RCNMhKM8pMMsZJMMJFLL5AJK01GpYlEH8WBWgGBFEKEDsZGSUpIw45LAtILhJPKw1MKQlJJgVJi0ht0XOCyml6xWBzvldsuE9ms0ZgrT5ZqDZUojBPnilKmiJFlRxBkRc9jBE4iQw1hwcygwQu////////////////////////////////////////////////////tbW16LE+6bND6bRI6rdM6rlS67xX7L5e7cFj7cVq7shwMbgtMbw0M8A7M8RCNMhKM8lNMsZJMMJFLL5BKbk8H6QtFYseCnUOAF4CC0gSFDEhHxkxJwJBMhVSMBVS6pme5I+X3ISP1nuHz3GAyGd4w15xvVVrt0xksURfrD1YpjVToS1OnSdJmSFElBpAkBQ8jRA3iQs0hgYx////////////////////////////////////////////////////////////////WVlZ6rdM6rlS67xX7L5e7cFj7cVq7shwMbguMbw0M8A7M8RDNMhKM8lNMsZJMMJGLL5BKbk9JK81GpclD4AWBGkFB1MLETwaGyQq7Y+b9J+l96yt76Ck6Jac4YuU24GM1HeFzW1+xmR2wVtvu1JptUpir0FdqjlWpDJRoCtMmyRHlh9Ckhk+jxM6iw02iAkz////////////////////////////////////////////////////////////////////////////////0tLSAAAA7cVq7shwMbguMbw1M8A7M8RDNMhLM8lNMsVKMMJGLL5CKbk9JrQ3H6QsyS5f0UBq11J132N/5HSK6oSU8JSe9aap9Kmq7Z2i5pKZ34iR2H6K0XSCymp6xWFzv1dtuU9ms0Zgrj9bpzdUozFQnilLmiJFlRxBkRc9jhE5igw1////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNKvhNKvhNKvhNLvhNLvhNLvhJMvhJNvhJNvhJOxCFYyzRi00Vt2VZ44GeC5niM64mX8Zmh9qqr8qao65qg5I+X3YWP1nuIz3KAymd4w19yvVVrt01lsURfrD1YpjZToi5OnShKmSFElBtAkBY8jRA4////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvxZQxyhbzjll1Utx3Fx74m2F536Q7o6a856k+K2u8aKl6Zed4oyV2oKN1HiFzW1+yGR2wVxvu1JptUpjsEJdqztXpTNSoCxNnCZHlh9Dkxk/jxM6////////////////////////////////////////////////////////////////////////////////////////////////////IgMNvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwhtUyS1e0D9q11F03WJ/5HOJ6oOT75Oe9KKn9aqr7p6i55Oa34mS2X6K0nWDy2p8xWF0v1ltuVBns0dhrkBcqThVozFQnypLmiNGlRxBkRc9////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJNvhJNvhJOxCBXyzJh0kRt2VV332aB5XeM7IeW8Zeg9aiq86ep7Jug5ZCY3YaQ13yI0HKByWh5xF9yvVZruE5lskVgrT5ZqDZUoi5PnShKmSFElBtA////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvxNPxidazThl1Upw21t64muF532P7YyZ8pyj+K2t8aKm6Zed4o2V3IKN1XmGzm5+yGV2wlxwu1NptktksENeqzxXpTRSoCxNnCZHmCBD////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwRpTySxe0D5p1k9z3mF+43KI6YGS7pGc9KGn9qus7p+j5pSb4ImT2X+L0nWDy2t7xmJ0v1luulFotElir0BcqThVozJQnypLmiNG////////////////////////////////////////////////////////////////////////////////////////////////////////////rhFCvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwx9WyjFh0kNs2FR232WB5XWK64WV8JWf9qep86ip7Jyh5ZGY3oaQ13yJ0HOByml5xGByvldsuE9ms0ZgrT5ZqDZUojBPnilK////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvhNOxiZazTdk1Elv21p64WmD53qO7IuY8pui96yt8qOm6pie442W24OO1XmGznB/x2Z3wl1xvFRqtkxksUNeqzxYpTRSoS1N////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwRlTyCtdzz1o105z3V5843CH6ICR7pCc86Cm9qys75+j6JSb4IqT2oCL03aEzGx9x2N1wFtuulFotElir0FcqjlWpDJR////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwx5VyjBg0UFr11J132N/5HSK6oSU8JSe9aap9Kmq7Zyh5pKZ3oeR2H2J0XOCymp6xWFzv1dtuU9ms0Zgrj9bpzdU////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhNLvhJMvhJNvhJNvhJOxSNZzDZj00Zu2ld44GiD5nmN7IqX8Zqi96us8aSn6pme446W3ISO1nqHz3GAyGd4w15xvVVrt0xksURfrD1Y////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////kg44vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNwBhSyCpczjtm1kxx3F18426G6H+Q7Y+b9J+l96yt76Ck6ZWc4YuU2oCM1HeFzW1+xmR2wVtvu1JptUpir0Fd////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwhxVyS1e0D9q11F03WJ/5HOJ6oOT75Oe9aSo9amq7Z2i5pKZ34iR2X6K0nWDy2p8xWF0v1ltuVBnEAYJ////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhNLvhJMvhJNvhJNvhJOxCFYyzRi00Vt2VZ44GeC5niM64mX8Zmh9qqr86Sn65mf5I+X3YWP1nuIz3KAymd4w19yvVVr////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvxNPxidazThl1Upw21t64muF532P7Y2Z852k+K2u8aKl6Zed4o2V3IKN1XmGzm5+yGV2wlxw////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////paWlvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwRpTySxe0D5p1k9z3mF+43KI6YKT75Kd9KKn9aqr7p6i5pSb4ImT2X+L0nWDy2t7AAAA////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAvhNJvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJNvhJNvhJOxCBXyzJh0kRt2VV332aB5XeM7IeW8Jig9qmr8qao7Jug5ZCY3YaQ13yI0HKB////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNvhNOxiZazTdk1Elv21p64WqE5nyO7YyZ8pyj+K2t8qOm6pie442W24OOWVlZ////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////REREvhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwRlTyCtdzz1o105z3WB95HGH6YGS7pGc9KGn9qys75+j6JSb4IqT////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNJvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwx9WyjFh0kNs2FR232WB5XaL64aV8Zeg9qep86ip7Jyh////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////vhNJvhNKvhNKvhNKvhNLvhNLvhNLvhJMvhJNvhJNvhJOxSNZzDZj1Edv2ll54WmD53qO7IuY8Zqi96us////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////AAAAvhNKvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJNwBhSyCpczzxo1k1y3V5843CH6ICR7Y+b////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////EQEGvhNKvhNKvhNLvhNLvhJMvhJMvhJNvhJOwx5VyjBg0UFr2FN23mSA5XWK////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////k5OTvhNLvhNLvhNLvhJMvhJNvhJNvhJOxSJYzDVjiC1H////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////xMTEAAAAAAAApaWl////////////////////////////////////////////////";
let transparencyGroupLutBytes = null;

function decodeLutBase64(base64) {
  if (typeof atob === 'function') {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return Uint8Array.from(Buffer.from(base64, 'base64'));
  }
  return new Uint8Array(0);
}

function findNonWhiteBounds(buf, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let i = 0, px = 0, py = 0; i < buf.length; i += 4, px++) {
    if (px === width) {
      px = 0;
      py++;
    }
    if (buf[i + 3] === 0) {
      continue;
    }
    if (buf[i] >= 245 && buf[i + 1] >= 245 && buf[i + 2] >= 245) {
      continue;
    }
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  return maxX < minX || maxY < minY ? null : [minX, minY, maxX, maxY];
}

function sampleFlatRgbLut(flat, grid, u, v) {
  const gx = Math.max(0, Math.min(grid - 1, u * (grid - 1)));
  const gy = Math.max(0, Math.min(grid - 1, v * (grid - 1)));
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const x1 = Math.min(grid - 1, x0 + 1);
  const y1 = Math.min(grid - 1, y0 + 1);
  const tx = gx - x0;
  const ty = gy - y0;
  const at = (x, y, c) => flat[(y * grid + x) * 3 + c];
  const rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const top = at(x0, y0, c) * (1 - tx) + at(x1, y0, c) * tx;
    const bottom = at(x0, y1, c) * (1 - tx) + at(x1, y1, c) * tx;
    rgb[c] = Math.round(top * (1 - ty) + bottom * ty);
  }
  return rgb;
}

function applyPageDisplayColorCorrection(ctx, canvas, correction) {
  if (!ctx || !canvas || !correction) {
    return;
  }
  if (correction.kind === 'mesh_function_lut_rgb') {
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const buf = image.data;
    const bounds = findNonWhiteBounds(buf, canvas.width, canvas.height);
    if (!bounds) {
      return;
    }
    const [minX, minY, maxX, maxY] = bounds;
    const widthSpan = Math.max(1, maxX - minX);
    const heightSpan = Math.max(1, maxY - minY);
    for (let i = 0, px = 0, py = 0; i < buf.length; i += 4, px++) {
      if (px === canvas.width) {
        px = 0;
        py++;
      }
      if (buf[i + 3] === 0) {
        continue;
      }
      if (buf[i] >= 245 && buf[i + 1] >= 245 && buf[i + 2] >= 245) {
        buf[i] = 255;
        buf[i + 1] = 255;
        buf[i + 2] = 255;
        continue;
      }
      const u = (px - minX) / widthSpan;
      const v = (py - minY) / heightSpan;
      const rgb = sampleFlatRgbLut(MESH_FUNCTION_LUT_RGB, MESH_FUNCTION_LUT_GRID, u, v);
      buf[i] = rgb[0];
      buf[i + 1] = rgb[1];
      buf[i + 2] = rgb[2];
    }
    ctx.putImageData(image, 0, 0);
    return;
  }
  if (correction.kind === 'transparency_group_lut_rgb') {
    if (!transparencyGroupLutBytes) {
      transparencyGroupLutBytes = decodeLutBase64(TRANSPARENCY_GROUP_LUT_RGB_BASE64);
    }
    if (!transparencyGroupLutBytes || transparencyGroupLutBytes.length === 0) {
      return;
    }
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const buf = image.data;
    const bounds = findNonWhiteBounds(buf, canvas.width, canvas.height);
    if (!bounds) {
      return;
    }
    const [minX, minY, maxX, maxY] = bounds;
    const widthSpan = Math.max(1, maxX - minX);
    const heightSpan = Math.max(1, maxY - minY);
    for (let i = 0, px = 0, py = 0; i < buf.length; i += 4, px++) {
      if (px === canvas.width) {
        px = 0;
        py++;
      }
      if (buf[i + 3] === 0 || (buf[i] >= 245 && buf[i + 1] >= 245 && buf[i + 2] >= 245)) {
        buf[i] = 255;
        buf[i + 1] = 255;
        buf[i + 2] = 255;
        buf[i + 3] = 255;
        continue;
      }
      const u = (px - minX) / widthSpan;
      const v = (py - minY) / heightSpan;
      const rgb = sampleFlatRgbLut(transparencyGroupLutBytes, TRANSPARENCY_GROUP_LUT_GRID, u, v);
      buf[i] = rgb[0];
      buf[i + 1] = rgb[1];
      buf[i + 2] = rgb[2];
      buf[i + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    return;
  }
  if (correction.kind !== 'mesh_cmyk_linear') {
    return;
  }
  const matrix = Array.isArray(correction.matrix) ? correction.matrix : null;
  const offset = Array.isArray(correction.offset) ? correction.offset : null;
  if (!matrix || matrix.length !== 9 || !offset || offset.length !== 3) {
    return;
  }
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const buf = image.data;
  const m00 = matrix[0], m01 = matrix[1], m02 = matrix[2];
  const m10 = matrix[3], m11 = matrix[4], m12 = matrix[5];
  const m20 = matrix[6], m21 = matrix[7], m22 = matrix[8];
  const b0 = offset[0], b1 = offset[1], b2 = offset[2];
  for (let i = 0; i < buf.length; i += 4) {
    if (buf[i + 3] === 0) {
      continue;
    }
    const r = buf[i] / 255;
    const g = buf[i + 1] / 255;
    const b = buf[i + 2] / 255;
    let nr = r * m00 + g * m10 + b * m20 + b0;
    let ng = r * m01 + g * m11 + b * m21 + b1;
    let nb = r * m02 + g * m12 + b * m22 + b2;
    if (nr < 0) nr = 0; else if (nr > 1) nr = 1;
    if (ng < 0) ng = 0; else if (ng > 1) ng = 1;
    if (nb < 0) nb = 0; else if (nb > 1) nb = 1;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum > 0.82 && chroma < 0.08) {
      const preserve = Math.min(1, (lum - 0.82) / 0.18) * Math.max(0, 1 - (chroma / 0.08));
      const keepOriginal = 0.85 * preserve;
      nr = nr * (1 - keepOriginal) + r * keepOriginal;
      ng = ng * (1 - keepOriginal) + g * keepOriginal;
      nb = nb * (1 - keepOriginal) + b * keepOriginal;
    }
    buf[i] = Math.round(nr * 255);
    buf[i + 1] = Math.round(ng * 255);
    buf[i + 2] = Math.round(nb * 255);
  }
  ctx.putImageData(image, 0, 0);
}

function applyPageHostBackgroundFromCanvas(host, canvas, ctx) {
  if (!host || !canvas || !ctx) return;
  const w = Number(canvas.width) || 0;
  const h = Number(canvas.height) || 0;
  if (w < 2 || h < 2) return;
  let data = null;
  try {
    data = ctx.getImageData(0, 0, w, h).data;
  } catch (_) {
    return;
  }
  if (!data || !data.length) return;
  const counts = new Map();
  let total = 0;
  const stride = Math.max(1, Math.floor(Math.max(w, h) / 360));
  const note = (x, y) => {
    const ix = Math.max(0, Math.min(w - 1, x));
    const iy = Math.max(0, Math.min(h - 1, y));
    const off = (iy * w + ix) * 4;
    const a = data[off + 3];
    if (!(a > 24)) return;
    const r = Math.round((data[off] || 0) / 16) * 16;
    const g = Math.round((data[off + 1] || 0) / 16) * 16;
    const b = Math.round((data[off + 2] || 0) / 16) * 16;
    const key = `${r},${g},${b}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    total += 1;
  };
  for (let x = 0; x < w; x += stride) {
    note(x, 0);
    note(x, h - 1);
  }
  for (let y = 0; y < h; y += stride) {
    note(0, y);
    note(w - 1, y);
  }
  if (total < 20 || !counts.size) return;
  let bestKey = '';
  let bestCount = 0;
  for (const [k, c] of counts.entries()) {
    if (c > bestCount) {
      bestKey = k;
      bestCount = c;
    }
  }
  // Only apply when edge color is clearly dominant; this avoids forcing
  // unusual backgrounds on normal white PDFs.
  if (!bestKey || bestCount / total < 0.55) return;
  const parts = bestKey.split(',').map((v) => Math.max(0, Math.min(255, Number(v) || 0)));
  host.style.backgroundColor = `rgb(${parts[0]}, ${parts[1]}, ${parts[2]})`;
}

// Utilities shared with operator/font modules.
var multiplyMatrix;
var translationMatrix;
var transformPoint;
var clamp01;
var rgbToCss;
var cmykToRgb;
var componentsToRGB;
var identity;
var getEffectiveDisplayScale;

(function initUtils() {
  const utils = (typeof window !== 'undefined' && window.__pdfUtils) || {};
  multiplyMatrix = utils.multiplyMatrix || function (m1, m2) {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
  };
  translationMatrix = utils.translationMatrix || function (dx, dy) {
    return [1, 0, 0, 1, dx, dy];
  };
  transformPoint = utils.transformPoint || function (x, y, m) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  };
  clamp01 = utils.clamp01 || function (v) {
    if (!isFinite(v))
      return 0;
    if (v < 0)
      return 0;
    if (v > 1)
      return 1;
    return v;
  };
  cmykToRgb = utils.cmykToRgb || function (c, m, y, k) {
    const r = 1 - Math.min(1, c + k);
    const g = 1 - Math.min(1, m + k);
    const b = 1 - Math.min(1, y + k);
    return [r, g, b];
  };
  rgbToCss = utils.rgbToCss || function (rgb, opacity = 1) {
    const r = Math.round(clamp01(rgb[0]) * 255);
    const g = Math.round(clamp01(rgb[1]) * 255);
    const b = Math.round(clamp01(rgb[2]) * 255);
    const alpha = clamp01(opacity);
    if (alpha >= 0.999)
      return `rgb(${r},${g},${b})`;
    return `rgba(${r},${g},${b},${alpha})`;
  };
  componentsToRGB = utils.componentsToRGB || function (components, space) {
    const vals = Array.isArray(components) ? components : [];
    const cs = String(space || 'DeviceRGB');
    if (cs === 'DeviceGray') {
      const g = clamp01(vals[0] ?? 0);
      return [g, g, g];
    }
    if (cs === 'DeviceRGB') {
      const r = clamp01(vals[0] ?? 0);
      const g = clamp01(vals[1] ?? r);
      const b = clamp01(vals[2] ?? g);
      return [r, g, b];
    }
    if (cs === 'DeviceCMYK') {
      const C = clamp01(vals[0] ?? 0);
      const M = clamp01(vals[1] ?? 0);
      const Y = clamp01(vals[2] ?? 0);
      const K = clamp01(vals[3] ?? 0);
      return cmykToRgb(C, M, Y, K);
    }
    if (vals.length >= 3) {
      return [clamp01(vals[0]), clamp01(vals[1]), clamp01(vals[2])];
    }
    const fallback = clamp01(vals[0] ?? 0);
    return [fallback, fallback, fallback];
  };
  identity = utils.IDENTITY_MATRIX || [1, 0, 0, 1, 0, 0];
  const parseScale = (tx) => {
    if (!tx || tx === 'none')
      return null;
    if (tx.startsWith('matrix3d(')) {
      const parts = tx.slice(9, -1).split(',').map(Number);
      if (parts.length >= 16) {
        const sx = Math.hypot(parts[0], parts[1], parts[2]);
        const sy = Math.hypot(parts[4], parts[5], parts[6]);
        return Math.max(sx, sy);
      }
    }
    if (tx.startsWith('matrix(')) {
      const parts = tx.slice(7, -1).split(',').map(Number);
      if (parts.length >= 6) {
        const sx = Math.hypot(parts[0], parts[1]);
        const sy = Math.hypot(parts[2], parts[3]);
        return Math.max(sx, sy);
      }
    }
    return null;
  };
  getEffectiveDisplayScale = function (out, wrapper) {
    if (typeof window === 'undefined')
      return 1;
    const target = out || wrapper;
    if (!target)
      return 1;
    try {
      const style = window.getComputedStyle(target);
      let s = parseScale(style.transform || style.webkitTransform);
      if (!s && wrapper && wrapper !== target) {
        const wrapStyle = window.getComputedStyle(wrapper);
        s = parseScale(wrapStyle.transform || wrapStyle.webkitTransform);
      }
      if (!s) {
        const rect = target.getBoundingClientRect();
        const cssW = target.clientWidth || parseFloat(style.width) || rect.width;
        if (rect.width && cssW) {
          s = rect.width / cssW;
        }
      }
      return Number.isFinite(s) && s > 0 ? s : 1;
    }
    catch (_e) {
      return 1;
    }
  };
})();

function decodeUtf16BeHexString(hexStr) {
  hexStr = hexStr.replace(/[<>\s]/g, '');
  const bytes = [];
  for (let i = 0; i < hexStr.length; i += 2) {
    bytes.push(parseInt(hexStr.substr(i, 2), 16));
  }
  let start = 0;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    start = 2;
  }
  let result = '';
  for (let i = start; i < bytes.length; i += 2) {
    if (i + 1 >= bytes.length)
      break;
    const high = bytes[i];
    const low = bytes[i + 1];
    const codeUnit = (high << 8) | low;
    if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF) {
      if (i + 3 < bytes.length) {
        const lowHigh = bytes[i + 2];
        const lowLow = bytes[i + 3];
        const lowSurrogate = (lowHigh << 8) | lowLow;
        if (lowSurrogate >= 0xDC00 && lowSurrogate <= 0xDFFF) {
          const codepoint = 0x10000 + ((codeUnit - 0xD800) << 10) + (lowSurrogate - 0xDC00);
          result += String.fromCodePoint(codepoint);
          i += 2;
          continue;
        }
      }
    }
    result += String.fromCharCode(codeUnit);
  }
  return result;
}

async function renderPage(pageData, outputContainer, viewportWrapper) {
  var _a;
  const layerMode = pageData && typeof pageData.layerMode === 'string'
    ? pageData.layerMode
    : 'all';
  const isHeadlessExport = typeof window !== 'undefined' && !!window.__PDF_RENDER_HEADLESS;
  const pageIndex = typeof (pageData?.pageIndex) === 'number' ? pageData.pageIndex : undefined;
  if (!outputContainer || !pageData) {
    return pushTextResult({
      ok: false,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      error: 'missing output container or page data'
    });
  }

  textRenderDebug = !!(typeof window !== 'undefined' && window.PDF_TEXT_DEBUG);

  // Use the full tokenizer (window.tokenize). The lightweight tokenizeContent
  // helper in images.js only extracts inline-image tokens and is not a full
  // PDF tokenizer, so using it alone would drop drawing operations and yield
  // blank pages.
  const tokenizeContent = typeof window !== 'undefined' ? window.tokenizeContent : null;
  const tokenize = typeof window !== 'undefined' ? window.tokenize : null;
  const tokenizer = tokenize;
  const buildFontMapFromCache = typeof window !== 'undefined' ? window.buildFontMapFromCache : null;
  const processCommands = typeof window !== 'undefined' ? window.processCommands : null;
  if (typeof tokenizer !== 'function' || typeof buildFontMapFromCache !== 'function' || typeof processCommands !== 'function') {
    const missing = [];
    if (typeof tokenizer !== 'function')
      missing.push('tokenize/tokenizeContent');
    if (typeof buildFontMapFromCache !== 'function')
      missing.push('buildFontMapFromCache');
    if (typeof processCommands !== 'function')
      missing.push('processCommands');
    return pushTextResult({
      ok: false,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      error: `missing text module dependencies: ${missing.join(', ')}`
    });
  }

  debugLog('Render page request', {
    width: pageData.width,
    height: pageData.height,
    contentLength: (_a = pageData.content)?.length
  });
  if (outputContainer && typeof outputContainer === 'object') {
    outputContainer.__pdfPageData = pageData;
    outputContainer.__pdfFontCache = pageData.fontCache || null;
  }

  const tokenSource = typeof pageData.content === 'string' ? pageData.content : '';
  const hasTextOperators = /\b(?:BT|Tj|TJ|'|")\b/.test(tokenSource);

  // Render at a stable DPI so external references (pdftoppm/mutool) match dimensions.
  const dpiOverride = (() => {
    const fromWin = (typeof window !== 'undefined' && window.PDF_RENDER_DPI);
    if (Number.isFinite(fromWin) && fromWin > 0)
      return Number(fromWin);
    const fromEnv = (typeof process !== 'undefined' && process?.env && process.env.PDF_RENDER_DPI);
    const parsedEnv = fromEnv ? Number(fromEnv) : NaN;
    if (Number.isFinite(parsedEnv) && parsedEnv > 0)
      return parsedEnv;
    return null;
  })();
  const hintedZoom = (typeof window !== 'undefined' && Number.isFinite(window.__PDF_LAST_VIEW_SCALE)) ? window.__PDF_LAST_VIEW_SCALE : 1;
  const zoomScale = isHeadlessExport
    ? 1
    : Math.max(1, hintedZoom, typeof getEffectiveDisplayScale === 'function' ? getEffectiveDisplayScale(outputContainer, viewportWrapper) : 1);
  const deviceScale = Math.max(1, (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)) ? window.devicePixelRatio : 1);

  // Extract rotation from page dictionary
  let pageRotation = 0;
  if (pageData.pageDict) {
    const rotateMatch = String(pageData.pageDict).match(/\/Rotate\s+(\d+)/);
    if (rotateMatch) {
      pageRotation = parseInt(rotateMatch[1]) % 360;
    }
  }

  // Get original page dimensions (before rotation)
  const originalWidth = pageData.width || 612;
  const originalHeight = pageData.height || 792;
  // Keep headless exports aligned with the debug toolkit reference renders
  // (pdftoppm/mutool at 144 DPI) to avoid resize noise during comparisons.
  const headlessTargetDpi = 144;
  const viewerTargetDpi = (!isHeadlessExport && !hasTextOperators && !dpiOverride) ? 72 : headlessTargetDpi;
  const targetDpi = dpiOverride || viewerTargetDpi;
  // Device + zoom aware scale keeps the backing store sharp even when the view is magnified.
  const renderScale = (targetDpi / 72) * deviceScale * zoomScale;

  // For 90/270 degree rotations, canvas needs to be swapped
  const needsSwap = pageRotation === 90 || pageRotation === 270;
  const logicalWidth = Math.max(1, needsSwap ? originalHeight : originalWidth);
  const logicalHeight = Math.max(1, needsSwap ? originalWidth : originalHeight);
  console.log('[ROTATION] needsSwap=', needsSwap, 'logicalWidth=', logicalWidth, 'logicalHeight=', logicalHeight);


  const MAX_DIMENSION = 16384;
  // Use rounding instead of ceiling so scale is symmetric across axes and
  // matches external rasterizers (e.g., pdftoppm at 150 DPI). Ceil can
  // introduce a one-pixel skew (e.g., 612 * 2.0833 -> 1275, 792 * 2.0833 -> 1651)
  // that subtly shifts text positioning.
  let width = Math.round(logicalWidth * renderScale);
  let height = Math.round(logicalHeight * renderScale);
  if (Math.max(width, height) > MAX_DIMENSION) {
    const clampScale = MAX_DIMENSION / Math.max(logicalWidth, logicalHeight);
    width = Math.ceil(logicalWidth * clampScale);
    height = Math.ceil(logicalHeight * clampScale);
  }
  let scaleX = width / logicalWidth;
  let scaleY = height / logicalHeight;

  const useContainerCanvas = (typeof HTMLCanvasElement !== 'undefined') && outputContainer instanceof HTMLCanvasElement;
  const interactiveSplitLayers = !useContainerCanvas && layerMode === 'all' && !isHeadlessExport;
  let canvas = null;
  if (useContainerCanvas) {
    canvas = outputContainer;
  } else {
    const directChildren = Array.from(outputContainer.children || []);
    const directCanvases = directChildren.filter((el) => el instanceof HTMLCanvasElement);
    const isOverlayCanvas = (el) =>
      el.classList.contains('edit-overlay-canvas') ||
      el.classList.contains('custom-text-render-layer') ||
      el.classList.contains('segment-overlay-canvas');
    canvas = directCanvases.find((el) => el.classList.contains('pdf-main-canvas'))
      || directCanvases.find((el) => !isOverlayCanvas(el))
      || null;
    if (canvas) {
      canvas.classList.add('pdf-main-canvas');
      canvas.dataset.renderRole = 'main';
      // Keep only a single main render canvas to avoid stale layers stacking.
      for (const existing of directCanvases) {
        if (existing === canvas) continue;
        if (isOverlayCanvas(existing)) continue;
        existing.remove();
      }
    }
  }
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.className = 'pdf-main-canvas';
    canvas.dataset.renderRole = 'main';
    if (!useContainerCanvas) outputContainer.appendChild(canvas);
  } else if (!canvas.classList.contains('pdf-main-canvas')) {
    canvas.classList.add('pdf-main-canvas');
    canvas.dataset.renderRole = 'main';
  }
  if (canvas.width !== width || canvas.height !== height) {
    console.log('[ROTATION] Setting canvas dimensions: width=', width, 'height=', height, 'styleWidth=', logicalWidth, 'styleHeight=', logicalHeight);
    canvas.width = width;
    canvas.height = height;
    canvas.style.width = logicalWidth + 'px';
    canvas.style.height = logicalHeight + 'px';
  }

  lastRenderedCanvas = canvas;

  // Use an alpha-capable surface so PDF transparency/blend modes compose
  // against actual page content instead of a forced white backdrop.
  const targetCtx = canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
  if (!targetCtx) {
    return pushTextResult({
      ok: false,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      error: '2d context unavailable'
    });
  }

  let oversample = (() => {
    if (typeof window !== 'undefined' && Number.isFinite(window.PDF_RENDER_OVERSAMPLE) && window.PDF_RENDER_OVERSAMPLE > 0) {
      return Number(window.PDF_RENDER_OVERSAMPLE);
    }
    // In headless export mode, default to 1x unless explicitly overridden.
    // This avoids washed-out text from unnecessary downsampling passes.
    if (typeof window !== 'undefined' && window.__PDF_RENDER_HEADLESS) {
      return 1;
    }
    return 2; // modest supersampling to sharpen downsampled output
  })();
  // Vector/image-only pages do not benefit much from the extra supersample pass,
  // but they do pay the full cost for large pattern and image rasterization.
  if (!hasTextOperators) {
    oversample = Math.min(oversample, 1);
  }
  const maxSide = Math.max(width, height);
  if (maxSide * oversample > MAX_DIMENSION) {
    oversample = Math.max(1, MAX_DIMENSION / maxSide);
  }

  let workCanvas = canvas;
  let drawCtx = targetCtx;
  let workWidth = width;
  let workHeight = height;
  if (oversample > 1) {
    workCanvas = document.createElement('canvas');
    workWidth = Math.round(width * oversample);
    workHeight = Math.round(height * oversample);
    workCanvas.width = workWidth;
    workCanvas.height = workHeight;
    workCanvas.style.width = `${logicalWidth}px`;
    workCanvas.style.height = `${logicalHeight}px`;
    drawCtx = workCanvas.getContext('2d', { alpha: true }) || workCanvas.getContext('2d');
    if (!drawCtx) {
      return pushTextResult({
        ok: false,
        subsystem: TEXT_SUBSYSTEM,
        stage: 'render-page',
        pageIndex,
        error: '2d context unavailable (work canvas)'
      });
    }
  }

  drawCtx.imageSmoothingEnabled = true;
  if (drawCtx.imageSmoothingQuality)
    drawCtx.imageSmoothingQuality = 'high';
  const shouldFillPageBackground = !pageData?.transparentBackground
    && layerMode !== 'text'
    && /\/Type\s*\/Page\b/.test((pageData && pageData.pageDict) || '');

  drawCtx.setTransform(1, 0, 0, 1, 0, 0);
  drawCtx.clearRect(0, 0, workCanvas.width, workCanvas.height);
  if (shouldFillPageBackground) {
    drawCtx.fillStyle = '#fff';
    drawCtx.fillRect(0, 0, workCanvas.width, workCanvas.height);
  }
  drawCtx.save();

  // Apply page rotation transformation
  // PDF /Rotate rotates the entire page coordinate system
  // Key: Content is in ORIGINAL space (612×792), canvas is SWAPPED (1650×1275)
  const pageBox = Array.isArray(pageData?.pageBox) ? pageData.pageBox : null;

  console.log('[ROTATION] pageRotation=', pageRotation, 'originalWidth=', originalWidth, 'originalHeight=', originalHeight);
  console.log('[ROTATION] workCanvas=', workCanvas.width, 'x', workCanvas.height, 'scaleX=', scaleX, 'scaleY=', scaleY, 'oversample=', oversample);

  if (pageRotation === 90) {
    // Rotate 90° clockwise for PDF with Y-up coordinate system
    console.log('[ROTATION] 90° CW with adjusted translation for top placement');
    drawCtx.translate(0, workCanvas.height);
    drawCtx.rotate(-Math.PI / 2);
    drawCtx.scale(scaleY * oversample, scaleX * oversample);
    drawCtx.scale(1, -1);
    // Positive X moves content down in canvas - use smaller offset to keep near top
    // Start from origin instead of halfway down
    drawCtx.translate(0, -originalWidth);
  } else if (pageRotation === 180) {
    // Rotate 180°
    drawCtx.translate(workCanvas.width, workCanvas.height);
    drawCtx.rotate(Math.PI);
    drawCtx.scale(scaleX * oversample, -scaleY * oversample);
  } else if (pageRotation === 270) {
    // Rotate 270° clockwise
    drawCtx.translate(0, workCanvas.height);
    drawCtx.rotate(-Math.PI / 2);
    drawCtx.scale(scaleY * oversample, -scaleX * oversample);
  } else {
    // No rotation
    drawCtx.translate(0, workCanvas.height);
    drawCtx.scale(scaleX * oversample, -scaleY * oversample);
  }

  console.log('[ROTATION] Transform matrix after rotation:', drawCtx.getTransform());

  const offsetX = pageBox ? pageBox[0] || 0 : 0;
  const offsetY = pageBox ? pageBox[1] || 0 : 0;
  if (offsetX !== 0 || offsetY !== 0) {
    drawCtx.translate(-offsetX, -offsetY);
  }

  const fonts = buildFontMapFromCache(pageData.fontCache);
  if (!Object.keys(fonts).length)
    debugLog('No parsed fonts available for page.');

  const paintResources = (typeof window !== 'undefined' && typeof window.preparePageImageResources === 'function')
    ? await window.preparePageImageResources(pageData, drawCtx)
    : null;

  const tokens = tokenizer(tokenSource, pageData?.contentBytes);
  const inlineTokenCount = tokens.filter((t) => t && t.op === 'INLINE').length;
  const textRuns = [];
  debugLog('Tokenized content', {
    tokens: tokens.length,
    inlineImages: inlineTokenCount,
    hasContentBytes: pageData?.contentBytes instanceof Uint8Array,
    contentBytesLength: pageData?.contentBytes?.length || 0
  });

  try {
    const omitRunIds = pageData && pageData.omitRunIds
      ? new Set(Array.from(pageData.omitRunIds).map((v) => Number(v)).filter((v) => Number.isFinite(v)))
      : null;
    const sharedRenderOptions = {
      omitRunIds: omitRunIds && omitRunIds.size ? omitRunIds : null
    };
    if (interactiveSplitLayers) {
      await processCommands(
        tokens,
        drawCtx,
        workCanvas,
        fonts,
        paintResources,
        null,
        null,
        tokenSource,
        {
          ...sharedRenderOptions,
          layerMode: 'base'
        }
      );
    } else {
      await processCommands(
        tokens,
        drawCtx,
        workCanvas,
        fonts,
        paintResources,
        textRuns,
        null,
        tokenSource,
        {
          ...sharedRenderOptions,
          layerMode
        }
      );
    }
  } catch (err) {
    console.error('[renderPage] Failed to render page:', err && err.stack ? err.stack : (err && err.message ? err.message : String(err)));
    drawCtx.restore();
    return pushTextResult({
      ok: false,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      error: err?.message || 'renderPage error'
    });
  } finally {
    drawCtx.restore();
  }

  if (oversample > 1 && workCanvas !== canvas) {
    targetCtx.setTransform(1, 0, 0, 1, 0, 0);
    targetCtx.clearRect(0, 0, canvas.width, canvas.height);
    if (shouldFillPageBackground) {
      targetCtx.fillStyle = '#fff';
      targetCtx.fillRect(0, 0, canvas.width, canvas.height);
    }
    // Use high-quality downsampling from supersampled buffer; nearest-neighbor
    // introduces jagged black/white edge artifacts on 1-bit scanned images.
    targetCtx.imageSmoothingEnabled = true;
    if (targetCtx.imageSmoothingQuality)
      targetCtx.imageSmoothingQuality = 'high';
    targetCtx.drawImage(workCanvas, 0, 0, workWidth, workHeight, 0, 0, width, height);
  }

  const contrast = (() => {
    const fromWin = (typeof window !== 'undefined' && window.PDF_RENDER_CONTRAST);
    if (Number.isFinite(fromWin))
      return Number(fromWin);
    const fromEnv = (typeof process !== 'undefined' && process?.env && process.env.PDF_RENDER_CONTRAST);
    const parsed = fromEnv ? Number(fromEnv) : NaN;
    if (Number.isFinite(parsed))
      return parsed;
    return 1;
  })();
  const gamma = (() => {
    const fromWin = (typeof window !== 'undefined' && window.PDF_RENDER_GAMMA);
    if (Number.isFinite(fromWin) && fromWin > 0)
      return Number(fromWin);
    const fromEnv = (typeof process !== 'undefined' && process?.env && process.env.PDF_RENDER_GAMMA);
    const parsed = fromEnv ? Number(fromEnv) : NaN;
    if (Number.isFinite(parsed) && parsed > 0)
      return parsed;
    return 1;
  })();
  if (contrast !== 1 || gamma !== 1) {
    const data = targetCtx.getImageData(0, 0, canvas.width, canvas.height);
    const buf = data.data;
    const c = contrast;
    const g = gamma;
    for (let i = 0; i < buf.length; i += 4) {
      for (let k = 0; k < 3; k++) {
        let v = buf[i + k] / 255;
        // contrast around 0.5
        v = ((v - 0.5) * c) + 0.5;
        if (v < 0) v = 0; else if (v > 1) v = 1;
        // gamma
        v = Math.pow(v, g);
        buf[i + k] = Math.max(0, Math.min(255, Math.round(v * 255)));
      }
    }
    targetCtx.putImageData(data, 0, 0);
  }

  if (pageData && pageData.__pdfDisplayColorCorrection) {
    applyPageDisplayColorCorrection(targetCtx, canvas, pageData.__pdfDisplayColorCorrection);
  }
  applyPageHostBackgroundFromCanvas(outputContainer, canvas, targetCtx);

  if (interactiveSplitLayers) {
    const textCanvas = document.createElement('canvas');
    textCanvas.width = width;
    textCanvas.height = height;
    await renderTextRunsStageCanvas(
      textCanvas,
      pageData,
      viewportWrapper,
      {
        width,
        height,
        logicalWidth,
        logicalHeight,
        pageRotation,
        originalWidth,
        scaleX,
        scaleY,
        offsetX,
        offsetY,
        tokens,
        fonts,
        tokenSource
      },
      null,
      textRuns
    );
    const model = buildModelSelectionData(textRuns, logicalWidth, logicalHeight, offsetX, offsetY);
    applyEditorSelectionPatches(outputContainer, model);
    outputContainer.__pdfTextSelectionModel = model;
    outputContainer.__pdfTextLines = buildStableTextLineObjects(model);
    const textLineFontCache = cloneFontCacheForTextLines(pageData.fontCache || null);
    if (textLineFontCache && Array.isArray(outputContainer.__pdfTextLines)) {
      for (const line of outputContainer.__pdfTextLines) {
        if (line && typeof line === 'object') {
          line.__pdfFontCache = textLineFontCache;
        }
      }
    }
    const textboxRects = getTextboxRectsFromStableLines(outputContainer.__pdfTextLines);
    await renderTextboxLayerCanvases(
      outputContainer,
      textCanvas,
      textboxRects,
      width / logicalWidth,
      height / logicalHeight,
      async (layer, rect) => {
        const renderState = {
          width,
          height,
          logicalWidth,
          logicalHeight,
          pageRotation,
          originalWidth,
          scaleX,
          scaleY,
          offsetX,
          offsetY,
          tokens,
          fonts,
          tokenSource
        };
        return renderTextboxRunsCanvas(layer, pageData, renderState, rect);
      },
      {
        logicalHeight,
        offsetX,
        offsetY
      }
    );
    syncRebuiltTextboxOverlays(outputContainer);
    outputContainer.__pdfTextLayerState = {
      pageData: { ...pageData, layerMode: 'all' },
      viewportWrapper,
      logicalHeight,
      offsetX,
      offsetY
    };
    outputContainer.__pdfHideTextLine = async (lineId) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return false;
      line.hidden = true;
      if (line.rebuiltText) {
        syncRebuiltTextboxVisibility(outputContainer, lineId, true);
      } else {
        syncTextboxCanvasVisibility(outputContainer, lineId, true);
      }
      return true;
    };
    outputContainer.__pdfShowTextLine = async (lineId) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return false;
      line.hidden = false;
      if (line.rebuiltText) {
        syncTextboxCanvasVisibility(outputContainer, lineId, true);
        syncRebuiltTextboxVisibility(outputContainer, lineId, false);
      } else {
        syncTextboxCanvasVisibility(outputContainer, lineId, false);
      }
      return true;
    };
    outputContainer.__pdfGetTextOperators = (lineId) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return [];
      return Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : [];
    };
    outputContainer.__pdfRebuildTextboxOperators = (lineId, editedText) => {
      const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
      const line = lines.find((item) => item && item.id === lineId);
      if (!line) return [];
      ensureLineRebuildSourceSnapshot(outputContainer, line);
      const normalizedText = normalizeTextboxEditableText(editedText);
      const rebuiltGroups = rebuildTextboxOperatorBlocks(line, normalizedText);
      line.rebuiltText = normalizedText;
      line.text = normalizedText;
      line.rebuiltOperatorGroups = rebuiltGroups.slice();
      line.hidden = false;
      syncTextboxCanvasVisibility(outputContainer, lineId, true);
      renderRebuiltTextboxOverlay(outputContainer, line);
      applyRebuiltTextboxSelectionPatch(outputContainer, line, normalizedText);
      clearCustomSelectionOverlay(outputContainer);
      return rebuiltGroups;
    };
    outputContainer.__pdfRerenderTextLayer = () => rerenderDedicatedTextLayer(outputContainer);
    installModelSelectionEngine(outputContainer);
    clearCustomSelectionOverlay(outputContainer);
  } else if (layerMode !== 'base' && !useContainerCanvas) {
    renderTextSelectionLayer(outputContainer, logicalWidth, logicalHeight, textRuns, offsetX, offsetY);
  } else {
    if (!useContainerCanvas) {
      clearTextboxLayerCanvases(outputContainer);
      delete outputContainer.__pdfTextLines;
      delete outputContainer.__pdfTextLayerState;
    }
  }
    return pushTextResult({
      ok: true,
      subsystem: TEXT_SUBSYSTEM,
      stage: 'render-page',
      pageIndex,
      data: interactiveSplitLayers
        ? {
          canvas,
          textCanvas: null,
          textboxCanvases: Array.from(outputContainer.querySelectorAll(getTextboxLayerSelector())),
          textRuns
        }
      : canvas
  });
}

function pdfMatrixToCss(ctm, pageHeight, offsetX, offsetY) {
  const [a, b, c, d, e, f] = ctm;
  return [a, -b, -c, d, e - offsetX, pageHeight + offsetY - f];
}

function clearCustomSelectionOverlay(layer) {
  if (!layer) return;
  const overlay = layer.querySelector('.custom-selection-overlay');
  if (overlay) {
    overlay.innerHTML = '';
    overlay.style.display = 'none';
  }
  if (typeof window !== 'undefined') {
    window.__pdfCustomSelection = null;
  }
  if (layer.__customSelectionState) {
    layer.__customSelectionState.selectedSpans = [];
    layer.__customSelectionState.selectedText = '';
    layer.__customSelectionState.selectedRects = [];
  }
}

function ensureCustomSelectionOverlay(layer) {
  if (!layer) return null;
  let overlay = layer.querySelector('.custom-selection-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'custom-selection-overlay';
    overlay.style.position = 'absolute';
    overlay.style.left = '0';
    overlay.style.top = '0';
    overlay.style.width = '100%';
    overlay.style.height = '100%';
    overlay.style.pointerEvents = 'none';
    overlay.style.zIndex = '6';
    overlay.style.display = 'none';
    layer.appendChild(overlay);
  }
  return overlay;
}

function composeTextFromCharRuns(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return '';
  let out = '';
  let prevRect = null;
  for (const run of runs) {
    if (!run || typeof run.text !== 'string' || !run.text) continue;
    const rect = run.rect;
    if (prevRect && rect) {
      const lineBreak = Math.abs(rect.top - prevRect.top) > Math.max(3, Math.min(rect.height, prevRect.height) * 0.65);
      if (lineBreak) {
        if (!out.endsWith('\n')) out += '\n';
      } else {
        const gap = rect.left - prevRect.right;
        const spaceThreshold = Math.max(1, Math.min(rect.height, prevRect.height) * 0.12);
        if (gap > spaceThreshold && !/\s$/.test(out) && !/^\s/.test(run.text)) {
          out += ' ';
        }
      }
    }
    out += run.text;
    if (rect) prevRect = rect;
  }
  return out.replace(/[ \t]+\n/g, '\n');
}

function composeTextFromSelectedChars(chars) {
  if (!Array.isArray(chars) || chars.length === 0) return '';
  let out = '';
  let prevChar = null;
  const heightSamples = chars
    .map((ch) => Number(ch && ch.rect && ch.rect.height))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const medianHeight = heightSamples.length
    ? (heightSamples[Math.floor((heightSamples.length - 1) / 2)] + heightSamples[Math.floor(heightSamples.length / 2)]) * 0.5
    : 12;
  const lineTol = Math.max(2, Math.min(18, medianHeight * 0.55));

  for (const chObj of chars) {
    const ch = typeof (chObj && chObj.ch) === 'string' ? chObj.ch : '';
    if (!ch) continue;
    const rect = chObj && chObj.rect;
    if (prevChar && prevChar.rect && rect) {
      const prevRect = prevChar.rect;
      const prevCy = prevRect.top + prevRect.height * 0.5;
      const curCy = rect.top + rect.height * 0.5;
      const lineBreak = Math.abs(curCy - prevCy) > lineTol;
      if (lineBreak) {
        if (!out.endsWith('\n')) out += '\n';
      } else if (!/\s/.test(ch) && !/\s$/.test(out)) {
        const gap = rect.left - prevRect.right;
        const spaceThreshold = Math.max(0.75, Math.min(8, medianHeight * 0.12));
        if (gap > spaceThreshold) {
          out += ' ';
        }
      }
    }
    out += ch;
    prevChar = chObj;
  }

  return out.replace(/[ \t]+\n/g, '\n');
}

function clearTextboxLayerCanvases(outputContainer) {
  if (!outputContainer) return;
  const layers = Array.from(outputContainer.querySelectorAll('.custom-textbox-layer'));
  for (const layer of layers) {
    if (layer && layer.parentNode) {
      layer.parentNode.removeChild(layer);
    }
  }
}

function clearRebuiltTextboxOverlays(outputContainer) {
  if (!outputContainer) return;
  const layers = Array.from(outputContainer.querySelectorAll('.custom-rebuilt-textbox-layer'));
  for (const layer of layers) {
    if (layer && layer.parentNode) {
      layer.parentNode.removeChild(layer);
    }
  }
}

function syncRebuiltTextboxVisibility(outputContainer, lineId, hidden) {
  if (!outputContainer || lineId == null || typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return false;
  const layer = outputContainer.querySelector(`.custom-rebuilt-textbox-layer[data-line-id="${CSS.escape(String(lineId))}"]`);
  if (!layer) return false;
  setTextboxCanvasHiddenState(layer, hidden);
  return true;
}

function getTextboxLayerSelector() {
  return '.custom-textbox-layer';
}

function createSvgNode(tagName) {
  return document.createElementNS('http://www.w3.org/2000/svg', tagName);
}

function formatSvgNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function buildGlyphSvgTransform(glyphMatrix, logicalHeight, offsetX, offsetY, rectLeft, rectTop) {
  if (!Array.isArray(glyphMatrix) || glyphMatrix.length < 6) return null;
  const a = Number(glyphMatrix[0]) || 0;
  const b = Number(glyphMatrix[1]) || 0;
  const c = Number(glyphMatrix[2]) || 0;
  const d = Number(glyphMatrix[3]) || 0;
  const e = Number(glyphMatrix[4]) || 0;
  const f = Number(glyphMatrix[5]) || 0;
  return `matrix(${formatSvgNumber(a)} ${formatSvgNumber(-b)} ${formatSvgNumber(c)} ${formatSvgNumber(-d)} ${formatSvgNumber(e - offsetX - rectLeft)} ${formatSvgNumber(logicalHeight + offsetY - f - rectTop)})`;
}

function renderTextboxRunsSvgLayer(rect, renderState) {
  if (!rect || !renderState || typeof window === 'undefined' || typeof window.getGlyphVectorSvgDefinitionByCharId !== 'function') {
    return null;
  }
  const glyphPlacements = Array.isArray(rect.glyphPlacements) ? rect.glyphPlacements : [];
  if (!glyphPlacements.length) return null;
  const width = Math.max(0, Number(rect.width) || 0);
  const height = Math.max(0, Number(rect.height) || 0);
  if (!(width > 0.5 && height > 0.5)) return null;
  const left = Number(rect.left) || 0;
  const top = Number(rect.top) || 0;
  const logicalHeight = Number(renderState.logicalHeight) || 0;
  const offsetX = Number(renderState.offsetX) || 0;
  const offsetY = Number(renderState.offsetY) || 0;
  const svg = createSvgNode('svg');
  svg.classList.add('custom-textbox-layer');
  svg.dataset.renderRole = 'textbox';
  svg.style.position = 'absolute';
  svg.style.left = `${left}px`;
  svg.style.top = `${top}px`;
  svg.style.width = `${width}px`;
  svg.style.height = `${height}px`;
  svg.style.pointerEvents = 'none';
  svg.style.zIndex = '4';
  svg.setAttribute('width', formatSvgNumber(width));
  svg.setAttribute('height', formatSvgNumber(height));
  svg.setAttribute('viewBox', `0 0 ${formatSvgNumber(width)} ${formatSvgNumber(height)}`);
  svg.setAttribute('overflow', 'visible');
  const defs = createSvgNode('defs');
  const seenDefs = new Set();
  let renderedGlyphs = 0;
  for (const placement of glyphPlacements) {
    if (!placement || !placement.charId) continue;
    const def = window.getGlyphVectorSvgDefinitionByCharId(placement.charId);
    if (!def || !def.pathData) continue;
    const defId = `pdf-glyph-${String(def.charId).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    if (!seenDefs.has(defId)) {
      seenDefs.add(defId);
      const path = createSvgNode('path');
      path.setAttribute('id', defId);
      path.setAttribute('d', def.pathData);
      path.setAttribute('fill-rule', 'nonzero');
      defs.appendChild(path);
    }
  }
  if (defs.childNodes.length) {
    svg.appendChild(defs);
  }
  for (const placement of glyphPlacements) {
    if (!placement || !placement.charId) continue;
    const def = window.getGlyphVectorSvgDefinitionByCharId(placement.charId);
    if (!def || !def.pathData) continue;
    const transform = buildGlyphSvgTransform(placement.matrix, logicalHeight, offsetX, offsetY, left, top);
    if (!transform) continue;
    const use = createSvgNode('use');
    const defId = `pdf-glyph-${String(def.charId).replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    use.setAttribute('href', `#${defId}`);
    use.setAttributeNS('http://www.w3.org/1999/xlink', 'href', `#${defId}`);
    use.setAttribute('transform', transform);
    use.setAttribute('fill', placement.color || '#000000');
    svg.appendChild(use);
    renderedGlyphs++;
  }
  return renderedGlyphs ? svg : null;
}

function getSelectionCharsForTextLine(outputContainer, line) {
  if (!outputContainer || !line) return [];
  const model = outputContainer.__pdfTextSelectionModel;
  const runIds = new Set(Array.isArray(line.runIds) ? line.runIds.map((id) => Number(id)).filter(Number.isFinite) : []);
  if (!model || !Array.isArray(model.chars) || !runIds.size) return [];
  return model.chars
    .filter((ch) => ch && runIds.has(Number(ch.runId)))
    .slice()
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

function cloneSelectionCharsForRebuild(chars) {
  if (!Array.isArray(chars)) return [];
  return chars.map((ch) => ({
    ch: typeof (ch && ch.ch) === 'string' ? ch.ch : '',
    order: Number(ch && ch.order) || 0,
    sourceRunId: Number.isFinite(Number(ch && ch.sourceRunId)) ? Number(ch.sourceRunId) : null,
    rect: ch && ch.rect ? {
      left: Number(ch.rect.left) || 0,
      top: Number(ch.rect.top) || 0,
      right: Number(ch.rect.right) || 0,
      bottom: Number(ch.rect.bottom) || 0,
      width: Number(ch.rect.width) || 0,
      height: Number(ch.rect.height) || 0
    } : null
  }));
}

function cloneGlyphPlacementsForRebuild(glyphs) {
  if (!Array.isArray(glyphs)) return [];
  return glyphs
    .map((glyph) => ({
      charId: glyph && glyph.charId ? String(glyph.charId) : '',
      matrix: Array.isArray(glyph && glyph.matrix) ? glyph.matrix.slice(0, 6).map((value) => Number(value) || 0) : null,
      color: glyph && glyph.color ? glyph.color : null
    }))
    .filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6);
}

function buildSyntheticBaseGlyphMatrix(outputContainer, line, fontCache) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  if (!primaryRun) return null;
  const fontName = typeof primaryRun.font === 'string' ? primaryRun.font : '';
  if (!fontName || typeof window === 'undefined' || typeof window.buildFontMapFromCache !== 'function') return null;
  const fonts = window.buildFontMapFromCache(fontCache || null);
  const fontEntry = fonts && (fonts[fontName] || fonts[String(fontName).replace(/^\//, '')] || null);
  if (!fontEntry) return null;
  const unitsPerEm = Math.max(
    1,
    Number(fontEntry.ttf && fontEntry.ttf.unitsPerEm)
      || Number(fontEntry.type1 && fontEntry.type1.unitsPerEm)
      || Number(fontEntry.cff && fontEntry.cff.unitsPerEm)
      || 1000
  );
  const fontSize = Math.max(0.0001, Number(primaryRun.fontSize) || 12);
  const logicalHeight = Number(outputContainer && outputContainer.__pdfTextLayerState && outputContainer.__pdfTextLayerState.logicalHeight)
    || Number(outputContainer && outputContainer.dataset && outputContainer.dataset.pageHeight)
    || 0;
  const offsetX = Number(outputContainer && outputContainer.__pdfTextLayerState && outputContainer.__pdfTextLayerState.offsetX) || 0;
  const offsetY = Number(outputContainer && outputContainer.__pdfTextLayerState && outputContainer.__pdfTextLayerState.offsetY) || 0;
  const cssX = Number(primaryRun.x) || Number(line && line.x) || 0;
  const cssY = Number(primaryRun.y) || Number(line && line.y) || 0;
  const pdfX = cssX + offsetX;
  const pdfY = logicalHeight + offsetY - cssY;
  const uxCss = Number.isFinite(Number(primaryRun.ux)) ? Number(primaryRun.ux) : 1;
  const uyCss = Number.isFinite(Number(primaryRun.uy)) ? Number(primaryRun.uy) : 0;
  const pdfUx = uxCss;
  const pdfUy = -uyCss;
  const scale = fontSize / unitsPerEm;
  return [
    pdfUx * scale,
    pdfUy * scale,
    -pdfUy * scale,
    pdfUx * scale,
    pdfX,
    pdfY
  ];
}

function getBaselineUnitVectorForRebuild(line) {
  const originalGlyphs = Array.isArray(line && line.__originalGlyphPlacementsForRebuild)
    ? line.__originalGlyphPlacementsForRebuild
    : [];
  const firstGlyph = originalGlyphs.find((glyph) => glyph && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6);
  if (firstGlyph) {
    const ux = Number(firstGlyph.matrix[0]) || 0;
    const uy = Number(firstGlyph.matrix[1]) || 0;
    const len = Math.hypot(ux, uy);
    if (len > 0.00001) {
      return { ux: ux / len, uy: uy / len };
    }
  }
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const ux = Number.isFinite(Number(primaryRun && primaryRun.ux)) ? Number(primaryRun.ux) : 1;
  const uy = Number.isFinite(Number(primaryRun && primaryRun.uy)) ? Number(primaryRun.uy) : 0;
  const len = Math.hypot(ux, uy);
  if (len > 0.00001) {
    return { ux: ux / len, uy: uy / len };
  }
  return { ux: 1, uy: 0 };
}

function projectRectBoundsToBaseline(rect, ux, uy) {
  if (!rect) return null;
  const left = Number(rect.left);
  const right = Number(rect.right);
  const top = Number(rect.top);
  const bottom = Number(rect.bottom);
  if (![left, right, top, bottom].every(Number.isFinite)) return null;
  const points = [
    [left, top],
    [right, top],
    [left, bottom],
    [right, bottom]
  ];
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    const value = point[0] * ux + point[1] * uy;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return { start: min, end: max };
}

function buildOriginalCharacterAdvanceSeries(line) {
  const originalChars = Array.isArray(line && line.__originalSelectionCharsForRebuild)
    ? line.__originalSelectionCharsForRebuild
    : [];
  if (!originalChars.length) return null;
  const { ux, uy } = getBaselineUnitVectorForRebuild(line);
  const projections = originalChars.map((item) => projectRectBoundsToBaseline(item && item.rect, ux, uy));
  const advances = [];
  for (let i = 0; i < projections.length; i++) {
    const current = projections[i];
    const next = i + 1 < projections.length ? projections[i + 1] : null;
    let advance = null;
    if (current && next) {
      advance = next.start - current.start;
    }
    if (!(Number.isFinite(advance) && advance > 0) && current) {
      advance = current.end - current.start;
    }
    if (!(Number.isFinite(advance) && advance > 0) && i > 0) {
      advance = advances[i - 1];
    }
    advances.push(Number.isFinite(advance) && advance > 0 ? advance : null);
  }
  return advances.some((value) => Number.isFinite(value) && value > 0) ? advances : null;
}

function buildLogicalSourceAdvanceData(line) {
  const selectionChars = Array.isArray(line && line.__originalSelectionCharsForRebuild)
    ? line.__originalSelectionCharsForRebuild
    : [];
  if (!selectionChars.length) return null;
  const charAdvances = buildOriginalCharacterAdvanceSeries(line) || [];
  const { ux, uy } = getBaselineUnitVectorForRebuild(line);
  const heights = selectionChars
    .map((item) => Number(item && item.rect && item.rect.height))
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b);
  const medianHeight = heights.length
    ? (heights[Math.floor((heights.length - 1) / 2)] + heights[Math.floor(heights.length / 2)]) * 0.5
    : 12;
  const spaceThreshold = Math.max(0.75, Math.min(8, medianHeight * 0.12));
  const items = [];
  let prevItem = null;
  for (let i = 0; i < selectionChars.length; i++) {
    const item = selectionChars[i];
    const ch = typeof (item && item.ch) === 'string' ? item.ch : '';
    const rect = item && item.rect ? item.rect : null;
    if (!ch) continue;
    if (prevItem && prevItem.rect && rect && !/\s/.test(prevItem.ch) && !/\s/.test(ch)) {
      const prevProj = projectRectBoundsToBaseline(prevItem.rect, ux, uy);
      const curProj = projectRectBoundsToBaseline(rect, ux, uy);
      const gap = prevProj && curProj ? (curProj.start - prevProj.end) : 0;
      if (Number.isFinite(gap) && gap > spaceThreshold) {
        items.push({ ch: ' ', advance: gap, synthetic: true });
      }
    }
    const advance = Number.isFinite(charAdvances[i]) ? charAdvances[i] : (Number(rect && rect.width) || null);
    items.push({
      ch,
      advance: Number.isFinite(advance) && advance > 0 ? advance : null,
      synthetic: false
    });
    prevItem = { ch, rect };
  }
  if (!items.length) return null;
  const logicalText = items.map((item) => item.ch).join('');
  return {
    text: logicalText,
    advances: items.map((item) => Number.isFinite(item.advance) && item.advance > 0 ? item.advance : null)
  };
}

function buildLogicalWordGapSequence(line) {
  const logicalSource = buildLogicalSourceAdvanceData(line);
  const text = logicalSource && typeof logicalSource.text === 'string'
    ? Array.from(logicalSource.text)
    : [];
  const advances = Array.isArray(logicalSource && logicalSource.advances)
    ? logicalSource.advances
    : [];
  if (!text.length || !advances.length) return [];
  const gaps = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== ' ') continue;
    const prev = i > 0 ? text[i - 1] : '';
    const next = i + 1 < text.length ? text[i + 1] : '';
    if (prev && !/\s/.test(prev) && next && !/\s/.test(next)) {
      const width = advances[i];
      if (Number.isFinite(width) && width > 0) {
        gaps.push(width);
      }
    }
  }
  return gaps;
}

function inferWordGapWidthFromOriginalLine(line) {
  const chars = Array.isArray(line && line.__originalSelectionCharsForRebuild)
    ? line.__originalSelectionCharsForRebuild
    : [];
  if (!chars.length) return 0;
  const { ux, uy } = getBaselineUnitVectorForRebuild(line);
  const byRun = new Map();
  for (const item of chars) {
    const sourceRunId = Number(item && item.sourceRunId);
    const rect = item && item.rect;
    if (!Number.isFinite(sourceRunId) || !rect) continue;
    const proj = projectRectBoundsToBaseline(rect, ux, uy);
    if (!proj) continue;
    const existing = byRun.get(sourceRunId);
    if (existing) {
      existing.start = Math.min(existing.start, proj.start);
      existing.end = Math.max(existing.end, proj.end);
    } else {
      byRun.set(sourceRunId, { sourceRunId, start: proj.start, end: proj.end });
    }
  }
  const runs = Array.from(byRun.values()).sort((a, b) => a.start - b.start);
  if (runs.length < 2) return 0;
  const gaps = [];
  for (let i = 0; i < runs.length - 1; i++) {
    const gap = runs[i + 1].start - runs[i].end;
    if (Number.isFinite(gap) && gap > 0.5) {
      gaps.push(gap);
    }
  }
  if (!gaps.length) return 0;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] || 0;
}

if (typeof window !== 'undefined') {
  window.__pdfInferWordGapWidthFromLine = function(line) {
    return inferWordGapWidthFromOriginalLine(line);
  };
}

function getMappedSourceCharIndex(sourceChars, editedChars, targetIndex) {
  const sourceLen = Array.isArray(sourceChars) ? sourceChars.length : 0;
  const editedLen = Array.isArray(editedChars) ? editedChars.length : 0;
  if (!(sourceLen > 0) || !(editedLen > 0)) return 0;
  const source = Array.isArray(sourceChars) ? sourceChars : [];
  const edited = Array.isArray(editedChars) ? editedChars : [];
  const shouldAlign = sourceLen <= 256 && editedLen <= 256;
  if (shouldAlign) {
    const dp = Array.from({ length: sourceLen + 1 }, () => new Uint16Array(editedLen + 1));
    for (let i = sourceLen - 1; i >= 0; i--) {
      for (let j = editedLen - 1; j >= 0; j--) {
        if (source[i] === edited[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }
    const exactMap = new Array(editedLen).fill(-1);
    let i = 0;
    let j = 0;
    while (i < sourceLen && j < editedLen) {
      if (source[i] === edited[j]) {
        exactMap[j] = i;
        i++;
        j++;
        continue;
      }
      if (dp[i + 1][j] >= dp[i][j + 1]) {
        i++;
      } else {
        j++;
      }
    }
    if (exactMap[targetIndex] >= 0) {
      return exactMap[targetIndex];
    }
    let prevEdited = targetIndex - 1;
    while (prevEdited >= 0 && exactMap[prevEdited] < 0) prevEdited--;
    let nextEdited = targetIndex + 1;
    while (nextEdited < editedLen && exactMap[nextEdited] < 0) nextEdited++;
    if (prevEdited >= 0 && nextEdited < editedLen) {
      const prevSource = exactMap[prevEdited];
      const nextSource = exactMap[nextEdited];
      const editedSpan = nextEdited - prevEdited;
      const sourceSpan = nextSource - prevSource;
      if (sourceSpan > 0 && editedSpan > 0) {
        const pos = targetIndex - prevEdited;
        const mapped = prevSource + Math.round((pos / editedSpan) * sourceSpan);
        return Math.max(0, Math.min(sourceLen - 1, mapped));
      }
    }
    if (prevEdited >= 0) {
      return Math.max(0, Math.min(sourceLen - 1, exactMap[prevEdited]));
    }
    if (nextEdited < editedLen) {
      return Math.max(0, Math.min(sourceLen - 1, exactMap[nextEdited]));
    }
  }
  let prefix = 0;
  while (prefix < sourceLen && prefix < editedLen && sourceChars[prefix] === editedChars[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < (sourceLen - prefix) &&
    suffix < (editedLen - prefix) &&
    sourceChars[sourceLen - 1 - suffix] === editedChars[editedLen - 1 - suffix]
  ) {
    suffix++;
  }
  if (targetIndex < prefix) return targetIndex;
  if (suffix > 0 && targetIndex >= editedLen - suffix) {
    return sourceLen - (editedLen - targetIndex);
  }
  const sourceMiddleStart = prefix;
  const sourceMiddleLen = Math.max(0, sourceLen - prefix - suffix);
  const editedMiddleStart = prefix;
  const editedMiddleLen = Math.max(1, editedLen - prefix - suffix);
  if (sourceMiddleLen <= 0) {
    return Math.max(0, Math.min(sourceLen - 1, prefix - 1));
  }
  const pos = Math.max(0, targetIndex - editedMiddleStart);
  const mapped = sourceMiddleStart + Math.round((pos / editedMiddleLen) * Math.max(0, sourceMiddleLen - 1));
  return Math.max(0, Math.min(sourceLen - 1, mapped));
}

function isSimpleSingleBytePdfFontForRebuild(line) {
  const pdfFont = getLinePdfFontForRebuild(line);
  if (!pdfFont || pdfFont.isComposite) return false;
  const encoding = String(pdfFont.encoding || '');
  return /WinAnsi|MacRoman|MacExpert|Standard/i.test(encoding) || getPdfBytesPerCharForLine(line) === 1;
}

function buildRebuiltAdvanceHintsFromOriginalLine(outputContainer, line, editedText) {
  if (!outputContainer || !line || typeof editedText !== 'string' || !editedText.length) return null;
  ensureLineRebuildSourceSnapshot(outputContainer, line);
  const originalChars = Array.isArray(line.__originalSelectionCharsForRebuild)
    ? line.__originalSelectionCharsForRebuild
    : [];
  if (!originalChars.length) return null;
  const logicalSource = buildLogicalSourceAdvanceData(line);
  const sourceCharsForWidths = logicalSource && typeof logicalSource.text === 'string'
    ? Array.from(logicalSource.text)
    : Array.from(String(line.__originalTextForRebuild || line.text || ''));
  const sourceWidths = Array.isArray(logicalSource && logicalSource.advances)
    ? logicalSource.advances.slice()
    : originalChars.map((item, index) => {
        const sourceAdvances = buildOriginalCharacterAdvanceSeries(line);
        const advance = Array.isArray(sourceAdvances) ? sourceAdvances[index] : null;
        if (Number.isFinite(advance) && advance > 0) return advance;
        const width = Number(item && item.rect && item.rect.width);
        return Number.isFinite(width) && width > 0 ? width : null;
      });
  const validWidths = sourceWidths.filter((width) => Number.isFinite(width) && width > 0);
  if (!validWidths.length) return null;
  const fallbackWidth = validWidths.reduce((sum, width) => sum + width, 0) / validWidths.length;
  const explicitSpaceWidth = Number(line && line.__rebuiltSpaceWidthOverride);
  const sourceText = sourceCharsForWidths;
  const editedChars = Array.from(String(editedText || ''));
  if (!editedChars.length) return null;
  const originalText = sourceText.join('');
  if (originalText && editedText !== originalText) {
    const inferredWordGap = inferWordGapWidthFromOriginalLine(line);
    const logicalWordGaps = buildLogicalWordGapSequence(line);
    let defaultSpaceWidth = null;
    if (Number.isFinite(explicitSpaceWidth) && explicitSpaceWidth > 0) {
      defaultSpaceWidth = explicitSpaceWidth;
    } else if (Number.isFinite(inferredWordGap) && inferredWordGap > 0) {
      defaultSpaceWidth = inferredWordGap;
    } else if (fallbackWidth > 0) {
      defaultSpaceWidth = fallbackWidth * 0.64;
    }
    let wordGapCursor = 0;
    const recomputedHints = editedChars.map((ch, index) => {
      if (ch !== ' ') return null;
      const prev = index > 0 ? editedChars[index - 1] : '';
      const next = index + 1 < editedChars.length ? editedChars[index + 1] : '';
      if (prev && !/\s/.test(prev) && next && !/\s/.test(next)) {
        const seqWidth = logicalWordGaps[wordGapCursor++];
        if (Number.isFinite(seqWidth) && seqWidth > 0) {
          return seqWidth;
        }
      }
      const mapped = getMappedSourceCharIndex(sourceText, editedChars, index);
      const mappedChar = sourceText[mapped] || '';
      const mappedWidth = sourceWidths[mapped];
      if (mappedChar === ' ' && Number.isFinite(mappedWidth) && mappedWidth > 0) {
        return mappedWidth;
      }
      return Number.isFinite(defaultSpaceWidth) && defaultSpaceWidth > 0 ? defaultSpaceWidth : null;
    });
    return recomputedHints.some((value) => Number.isFinite(value) && value > 0) ? recomputedHints : null;
  }
  const hints = [];
  const sourceLen = Math.max(1, sourceText.length);
  const editedLen = editedChars.length;
  for (let i = 0; i < editedLen; i++) {
    const mapped = getMappedSourceCharIndex(sourceText, editedChars, i);
    const sourceChar = sourceText[mapped] || '';
    let width = sourceWidths[mapped];
    if (editedChars[i] !== sourceChar && editedChars[i] !== ' ') {
      hints.push(null);
      continue;
    }
    if (!(Number.isFinite(width) && width > 0)) {
      width = fallbackWidth;
    }
    if (!(Number.isFinite(width) && width > 0)) {
      width = Math.max(1, Number(line.width) || 1) / editedLen;
    }
    if (editedChars[i] === ' ') {
      if (Number.isFinite(explicitSpaceWidth) && explicitSpaceWidth > 0) {
        width = explicitSpaceWidth;
      } else if (!(width > 0.01)) {
        width = fallbackWidth * 0.45;
      }
    }
    hints.push(width);
  }
  return hints;
}

function buildTailTrimmedGlyphPlacementsFromOriginalLine(line, editedText) {
  if (!line || typeof editedText !== 'string') return null;
  const originalText = String(line.__originalTextForRebuild || line.text || '');
  if (!originalText || editedText === originalText) return null;
  if (!originalText.startsWith(editedText)) return null;
  const trimmedSuffix = originalText.slice(editedText.length);
  if (!trimmedSuffix.length) return null;
  const visibleTrimCount = Array.from(trimmedSuffix).filter((ch) => !/\s/.test(ch)).length;
  const originalGlyphs = Array.isArray(line.__originalGlyphPlacementsForRebuild)
    ? cloneGlyphPlacementsForRebuild(line.__originalGlyphPlacementsForRebuild)
    : [];
  if (!originalGlyphs.length) return null;
  if (!(visibleTrimCount > 0) || visibleTrimCount > originalGlyphs.length) return null;
  return originalGlyphs.slice(0, originalGlyphs.length - visibleTrimCount);
}

function buildPrefixPreservedAppendedGlyphPlacements(outputContainer, line, editedText) {
  if (!outputContainer || !line || typeof editedText !== 'string') return null;
  const originalText = String(line.__originalTextForRebuild || line.text || '');
  if (!originalText || !editedText.startsWith(originalText) || editedText.length <= originalText.length) return null;
  const suffix = editedText.slice(originalText.length);
  if (!suffix.length) return null;
  const originalGlyphs = Array.isArray(line.__originalGlyphPlacementsForRebuild)
    ? cloneGlyphPlacementsForRebuild(line.__originalGlyphPlacementsForRebuild)
    : [];
  const lastRun = Array.isArray(line.runs) && line.runs.length ? line.runs[line.runs.length - 1] : null;
  if (!lastRun || typeof window === 'undefined' || typeof window.buildRebuiltGlyphPlacements !== 'function') return null;
  let baseMatrix = null;
  if (originalGlyphs.length) {
    const first = originalGlyphs[0];
    const a = Number(first.matrix && first.matrix[0]) || 0;
    const b = Number(first.matrix && first.matrix[1]) || 0;
    const len = Math.hypot(a, b) || 1;
    baseMatrix = first.matrix.slice(0, 6);
    baseMatrix[4] = (Number(first.matrix[4]) || 0) + (a / len) * (Number(line.width) || 0);
    baseMatrix[5] = (Number(first.matrix[5]) || 0) + (b / len) * (Number(line.width) || 0);
  } else {
    baseMatrix = buildSyntheticBaseGlyphMatrix(outputContainer, line, line.__pdfFontCache || outputContainer.__pdfFontCache || null);
    if (Array.isArray(baseMatrix) && baseMatrix.length >= 6) {
      const a = Number(baseMatrix[0]) || 0;
      const b = Number(baseMatrix[1]) || 0;
      const len = Math.hypot(a, b) || 1;
      baseMatrix[4] += (a / len) * (Number(line.width) || 0);
      baseMatrix[5] += (b / len) * (Number(line.width) || 0);
    }
  }
  if (!Array.isArray(baseMatrix) || baseMatrix.length < 6) return null;
  const suffixGlyphData = window.buildRebuiltGlyphPlacements(
    line.__pdfFontCache || outputContainer.__pdfFontCache || null,
    lastRun.font,
    suffix,
    {
      baseMatrix,
      fontSize: Number(lastRun.fontSize) || 12,
      color: lastRun.color || '#000000',
      charSpacing: Number(lastRun.charSpacing) || 0,
      wordSpacing: Number(lastRun.wordSpacing) || 0
    }
  );
  const suffixGlyphs = suffixGlyphData && Array.isArray(suffixGlyphData.glyphPlacements)
    ? suffixGlyphData.glyphPlacements
    : [];
  if (!suffixGlyphs.length) return null;
  return originalGlyphs.concat(suffixGlyphs);
}

function getOriginalOperatorGroupsForRebuild(line) {
  if (Array.isArray(line && line.__originalOperatorGroupsForRebuild) && line.__originalOperatorGroupsForRebuild.length) {
    return line.__originalOperatorGroupsForRebuild.slice();
  }
  return Array.isArray(line && line.operatorGroups) ? line.operatorGroups.slice() : [];
}

function ensureLineRebuildSourceSnapshot(outputContainer, line) {
  if (!line) return;
  if (typeof line.__originalTextForRebuild !== 'string') {
    line.__originalTextForRebuild = typeof line.text === 'string' ? line.text : '';
  }
  if (!Array.isArray(line.__originalRunsForRebuild)) {
    line.__originalRunsForRebuild = Array.isArray(line.runs)
      ? line.runs.map((run) => ({
          text: typeof (run && run.text) === 'string' ? run.text : ''
        }))
      : [];
  }
  if (!Array.isArray(line.__originalGlyphPlacementsForRebuild)) {
    line.__originalGlyphPlacementsForRebuild = cloneGlyphPlacementsForRebuild(line.glyphPlacements);
  }
  if (!Array.isArray(line.__originalOperatorGroupsForRebuild)) {
    line.__originalOperatorGroupsForRebuild = Array.isArray(line.operatorGroups)
      ? line.operatorGroups.slice()
      : [];
  }
  if (!Array.isArray(line.__originalSelectionCharsForRebuild)) {
    line.__originalSelectionCharsForRebuild = cloneSelectionCharsForRebuild(getSelectionCharsForTextLine(outputContainer, line));
  }
}

function projectPointToLine(x, y, originX, originY, ux, uy) {
  return ((Number(x) || 0) - originX) * ux + ((Number(y) || 0) - originY) * uy;
}

function buildFallbackGlyphPlacementsFromOriginalLine(outputContainer, line, editedText) {
  if (!outputContainer || !line || typeof editedText !== 'string' || !editedText.length) return [];
  ensureLineRebuildSourceSnapshot(outputContainer, line);
  const sourcePlacements = Array.isArray(line.__originalGlyphPlacementsForRebuild)
    ? line.__originalGlyphPlacementsForRebuild.filter((glyph) => glyph && glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6)
    : [];
  if (!sourcePlacements.length) return [];
  const selectionChars = Array.isArray(line.__originalSelectionCharsForRebuild)
    ? line.__originalSelectionCharsForRebuild
    : getSelectionCharsForTextLine(outputContainer, line);
  if (!selectionChars.length) return [];
  const basePlacement = sourcePlacements[0];
  const baseMatrix = Array.isArray(basePlacement.matrix) ? basePlacement.matrix.slice(0, 6) : null;
  if (!baseMatrix) return [];
  const baselineX = Number(baseMatrix[0]) || 0;
  const baselineY = Number(baseMatrix[1]) || 0;
  const baselineLen = Math.hypot(baselineX, baselineY) || 1;
  const ux = baselineX / baselineLen;
  const uy = baselineY / baselineLen;
  const originX = Number(baseMatrix[4]) || 0;
  const originY = Number(baseMatrix[5]) || 0;
  const sourceChars = Array.from(String(line.__originalTextForRebuild || line.text || ''));
  if (!sourceChars.length) return [];

  const sourceItems = sourceChars.map((ch) => ({
    ch,
    placement: null,
    advance: 0
  }));
  let placementIndex = 0;
  for (let i = 0; i < sourceItems.length; i++) {
    if (!/\s/.test(sourceItems[i].ch) && placementIndex < sourcePlacements.length) {
      sourceItems[i].placement = sourcePlacements[placementIndex++];
    }
  }

  const widthWeights = sourceItems.map((_item, index) => {
    const rect = selectionChars[index] && selectionChars[index].rect;
    const width = Number(rect && rect.width);
    return Number.isFinite(width) && width > 0 ? width : 1;
  });
  const visibleIndexes = sourceItems
    .map((item, index) => (item.placement ? index : -1))
    .filter((index) => index >= 0);

  for (let vi = 0; vi < visibleIndexes.length; vi++) {
    const currentIndex = visibleIndexes[vi];
    const nextIndex = vi + 1 < visibleIndexes.length ? visibleIndexes[vi + 1] : -1;
    const currentPlacement = sourceItems[currentIndex].placement;
    const currentStart = projectPointToLine(
      currentPlacement.matrix[4],
      currentPlacement.matrix[5],
      originX,
      originY,
      ux,
      uy
    );
    let segmentAdvance = 0;
    if (nextIndex >= 0) {
      const nextPlacement = sourceItems[nextIndex].placement;
      const nextStart = projectPointToLine(
        nextPlacement.matrix[4],
        nextPlacement.matrix[5],
        originX,
        originY,
        ux,
        uy
      );
      segmentAdvance = Math.max(0, nextStart - currentStart);
    } else {
      const rect = selectionChars[currentIndex] && selectionChars[currentIndex].rect;
      segmentAdvance = Math.max(1, Number(rect && rect.width) || baselineLen * 0.6);
    }
    const endExclusive = nextIndex >= 0 ? nextIndex : (currentIndex + 1);
    let weightTotal = 0;
    for (let i = currentIndex; i < endExclusive; i++) {
      weightTotal += widthWeights[i] || 1;
    }
    if (!(weightTotal > 0)) weightTotal = Math.max(1, endExclusive - currentIndex);
    for (let i = currentIndex; i < endExclusive; i++) {
      const weight = widthWeights[i] || 1;
      sourceItems[i].advance = segmentAdvance * (weight / weightTotal);
    }
  }

  const glyphPools = new Map();
  let fallbackSpaceAdvance = 0;
  let visibleAdvanceTotal = 0;
  let visibleAdvanceCount = 0;
  for (const item of sourceItems) {
    if (/\s/.test(item.ch)) {
      if (item.advance > 0) fallbackSpaceAdvance = Math.max(fallbackSpaceAdvance, item.advance);
      continue;
    }
    if (!(item.advance > 0) || !item.placement || !item.placement.charId) continue;
    visibleAdvanceTotal += item.advance;
    visibleAdvanceCount++;
    const list = glyphPools.get(item.ch) || [];
    list.push({
      charId: item.placement.charId,
      advance: item.advance,
      color: item.placement.color || ((line.runs && line.runs[0] && line.runs[0].color) || '#000000')
    });
    glyphPools.set(item.ch, list);
  }

  if (!(fallbackSpaceAdvance > 0)) {
    fallbackSpaceAdvance = visibleAdvanceCount > 0
      ? (visibleAdvanceTotal / visibleAdvanceCount) * 0.5
      : Math.max(1, baselineLen * 0.25);
  }
  const averageAdvance = visibleAdvanceCount > 0
    ? (visibleAdvanceTotal / visibleAdvanceCount)
    : Math.max(1, fallbackSpaceAdvance);

  const placements = [];
  const poolIndexes = new Map();
  let cursor = 0;
  for (const ch of Array.from(editedText)) {
    if (/\s/.test(ch)) {
      cursor += fallbackSpaceAdvance;
      continue;
    }
    const pool = glyphPools.get(ch) || null;
    if (!pool || !pool.length) {
      cursor += averageAdvance;
      continue;
    }
    const nextPoolIndex = poolIndexes.get(ch) || 0;
    const sample = pool[nextPoolIndex % pool.length];
    poolIndexes.set(ch, nextPoolIndex + 1);
    placements.push({
      charId: sample.charId,
      matrix: [
        baseMatrix[0],
        baseMatrix[1],
        baseMatrix[2],
        baseMatrix[3],
        originX + ux * cursor,
        originY + uy * cursor
      ],
      color: sample.color || '#000000'
    });
    cursor += sample.advance || averageAdvance;
  }
  return placements;
}

function canvasHasVisiblePixels(canvas) {
  if (!canvas || typeof canvas.getContext !== 'function' || !(canvas.width > 0) || !(canvas.height > 0)) return false;
  const ctx = canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
  if (!ctx) return false;
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = image && image.data;
  if (!data) return false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 0) return true;
  }
  return false;
}

async function renderRebuiltTextboxCanvasLayer(outputContainer, line) {
  if (!outputContainer || !line || !Array.isArray(line.rebuiltOperatorGroups) || !line.rebuiltOperatorGroups.length) return null;
  if (typeof window === 'undefined' || typeof window.tokenize !== 'function' || typeof processCommands !== 'function' || typeof buildFontMapFromCache !== 'function') {
    return null;
  }
  const textLayerState = outputContainer.__pdfTextLayerState || null;
  const pageData = textLayerState && textLayerState.pageData ? textLayerState.pageData : null;
  if (!pageData || !(pageData.fontCache)) return null;
  const selectionModel = outputContainer.__pdfTextSelectionModel || null;
  const pageWidth = Number(selectionModel && selectionModel.pageWidth) || Number(pageData && pageData.width) || 0;
  const pageHeight = Number(selectionModel && selectionModel.pageHeight) || Number(pageData && pageData.height) || 0;
  const logicalHeight = Number(textLayerState && textLayerState.logicalHeight) || 0;
  const offsetX = Number(textLayerState && textLayerState.offsetX) || 0;
  const offsetY = Number(textLayerState && textLayerState.offsetY) || 0;
  const pageCanvas = outputContainer.querySelector('canvas.pdf-main-canvas');
  const scaleX = (pageCanvas && pageWidth > 0) ? ((Number(pageCanvas.width) || 0) / pageWidth) : 1;
  const scaleY = (pageCanvas && pageHeight > 0) ? ((Number(pageCanvas.height) || 0) / pageHeight) : 1;
  const left = Number(line.left) || 0;
  const top = Number(line.top) || 0;
  const width = Math.max(1, Number(line.width) || 1);
  const height = Math.max(1, Number(line.height) || 1);
  const widthPx = Math.max(1, Math.ceil(width * scaleX));
  const heightPx = Math.max(1, Math.ceil(height * scaleY));
  const primaryRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
  const rebuiltBlocks = Array.isArray(line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups.slice() : [];
  if (!hasTextboxTextPositioningOperator(rebuiltBlocks) && primaryRun) {
    const pdfX = (Number(primaryRun.x) || 0) + offsetX;
    const pdfY = logicalHeight + offsetY - (Number(primaryRun.y) || 0);
    rebuiltBlocks.splice(0, 0, `1 0 0 1 ${formatPdfNumber(pdfX)} ${formatPdfNumber(pdfY)} Tm`);
  }
  const source = `BT\n${rebuiltBlocks.join('\n')}\nET`;
  const tokens = window.tokenize(source);
  if (!Array.isArray(tokens) || !tokens.length) return null;
  const fonts = buildFontMapFromCache(line.__pdfFontCache || outputContainer.__pdfFontCache || pageData.fontCache || null);
  const seededFontName = primaryRun && typeof primaryRun.font === 'string' ? primaryRun.font : '';
  const seededFont = (seededFontName && fonts && fonts[seededFontName]) ? fonts[seededFontName] : null;
  const seededFontSize = Number(primaryRun && primaryRun.fontSize) || 0;
  const stageWidth = Math.max(widthPx, Math.ceil(Math.max(1, pageWidth) * scaleX));
  const stageHeight = Math.max(heightPx, Math.ceil(Math.max(1, pageHeight) * scaleY));
  const stageCanvas = document.createElement('canvas');
  stageCanvas.width = stageWidth;
  stageCanvas.height = stageHeight;
  const stageCtx = stageCanvas.getContext('2d', { alpha: true }) || stageCanvas.getContext('2d');
  if (!stageCtx) return null;
  const paintResources = (typeof window.preparePageImageResources === 'function')
    ? await window.preparePageImageResources(pageData, stageCtx)
    : null;
  stageCtx.clearRect(0, 0, stageWidth, stageHeight);
  stageCtx.save();
  stageCtx.translate(0, stageCanvas.height);
  stageCtx.scale(scaleX, -scaleY);
  stageCtx.translate(-offsetX, -offsetY);
  try {
    await processCommands(
      tokens,
      stageCtx,
      stageCanvas,
      fonts,
      paintResources,
      [],
      {
        currentFont: seededFont,
        currentFontName: seededFontName,
        currentFontSize: seededFontSize
      },
      source,
      { layerMode: 'text' }
    );
  } finally {
    stageCtx.restore();
  }
  if (!canvasHasVisiblePixels(stageCanvas)) return null;
  const cropX = Math.max(0, Math.floor(left * scaleX));
  const cropY = Math.max(0, Math.floor(top * scaleY));
  const cropW = Math.min(stageCanvas.width - cropX, widthPx);
  const cropH = Math.min(stageCanvas.height - cropY, heightPx);
  if (!(cropW > 0 && cropH > 0)) return null;
  const canvas = document.createElement('canvas');
  canvas.className = 'custom-rebuilt-textbox-layer';
  canvas.dataset.lineId = String(line.id);
  canvas.style.position = 'absolute';
  canvas.style.left = `${left}px`;
  canvas.style.top = `${top}px`;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  canvas.style.pointerEvents = 'none';
  canvas.style.zIndex = '7';
  canvas.width = widthPx;
  canvas.height = heightPx;
  const ctx = canvas.getContext('2d', { alpha: true }) || canvas.getContext('2d');
  if (!ctx) return null;
  ctx.clearRect(0, 0, widthPx, heightPx);
  ctx.drawImage(stageCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
  return canvasHasVisiblePixels(canvas) ? canvas : null;
}

async function renderRebuiltTextboxOverlay(outputContainer, line) {
  if (!outputContainer || !line || !line.id || typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return null;
  const text = typeof line.rebuiltText === 'string' ? line.rebuiltText : '';
  if (!text.length) return null;
  ensureLineRebuildSourceSnapshot(outputContainer, line);
  const existing = outputContainer.querySelector(`.custom-rebuilt-textbox-layer[data-line-id="${CSS.escape(String(line.id))}"]`);
  if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
  const left = Number(line.left) || 0;
  const top = Number(line.top) || 0;
  const width = Math.max(1, Number(line.width) || 1);
  const height = Math.max(1, Number(line.height) || 1);
  const primaryRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
  const fontSize = Math.max(1, Number(primaryRun && primaryRun.fontSize) || Math.max(12, height * 0.82));
  const color = (primaryRun && primaryRun.color) || '#000000';
  const baseGlyphPlacement = Array.isArray(line.glyphPlacements) && line.glyphPlacements.length
    ? line.glyphPlacements.find((glyph) => glyph && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6)
    : null;
  const syntheticBaseMatrix = !baseGlyphPlacement
    ? buildSyntheticBaseGlyphMatrix(outputContainer, line, line.__pdfFontCache || outputContainer.__pdfFontCache || null)
    : null;
  const rebuiltGlyphData = typeof window !== 'undefined' && typeof window.buildRebuiltGlyphPlacements === 'function'
    ? window.buildRebuiltGlyphPlacements(
        line.__pdfFontCache || outputContainer.__pdfFontCache || null,
        primaryRun && primaryRun.font,
        text,
        {
          baseMatrix: baseGlyphPlacement && Array.isArray(baseGlyphPlacement.matrix)
            ? baseGlyphPlacement.matrix
            : syntheticBaseMatrix,
          fontSize,
          color,
          charSpacing: primaryRun && Number.isFinite(Number(primaryRun.charSpacing)) ? Number(primaryRun.charSpacing) : 0,
          wordSpacing: primaryRun && Number.isFinite(Number(primaryRun.wordSpacing)) ? Number(primaryRun.wordSpacing) : 0,
          advanceHints: buildRebuiltAdvanceHintsFromOriginalLine(outputContainer, line, text)
        }
      )
    : null;
  const rebuiltGlyphPlacements = rebuiltGlyphData && Array.isArray(rebuiltGlyphData.glyphPlacements)
    ? rebuiltGlyphData.glyphPlacements
    : [];
  const fallbackGlyphPlacements = buildFallbackGlyphPlacementsFromOriginalLine(outputContainer, line, text);
  const originalTextForRebuild = typeof line.__originalTextForRebuild === 'string' ? line.__originalTextForRebuild : '';
  const originalGlyphPlacements = Array.isArray(line.__originalGlyphPlacementsForRebuild)
    ? cloneGlyphPlacementsForRebuild(line.__originalGlyphPlacementsForRebuild)
    : [];
  const tailTrimmedGlyphPlacements = buildTailTrimmedGlyphPlacementsFromOriginalLine(line, text);
  const prefixPreservedAppendedGlyphPlacements = buildPrefixPreservedAppendedGlyphPlacements(outputContainer, line, text);
  const hasSpaceWidthOverride = Number.isFinite(Number(line && line.__rebuiltSpaceWidthOverride))
    && Number(line.__rebuiltSpaceWidthOverride) > 0;
  const visibleEditedChars = Array.from(text).filter((ch) => !/\s/.test(ch)).length;
  let finalGlyphPlacements = [];
  if (!hasSpaceWidthOverride && originalTextForRebuild && text === originalTextForRebuild && originalGlyphPlacements.length) {
    finalGlyphPlacements = originalGlyphPlacements;
  } else if (!hasSpaceWidthOverride && prefixPreservedAppendedGlyphPlacements && prefixPreservedAppendedGlyphPlacements.length) {
    finalGlyphPlacements = prefixPreservedAppendedGlyphPlacements;
  } else if (!hasSpaceWidthOverride && tailTrimmedGlyphPlacements && tailTrimmedGlyphPlacements.length) {
    finalGlyphPlacements = tailTrimmedGlyphPlacements;
  } else if (
    rebuiltGlyphPlacements.length
    && (
      rebuiltGlyphPlacements.length >= visibleEditedChars
      || rebuiltGlyphPlacements.length >= fallbackGlyphPlacements.length
    )
  ) {
    finalGlyphPlacements = rebuiltGlyphPlacements;
  } else if (fallbackGlyphPlacements.length) {
    finalGlyphPlacements = fallbackGlyphPlacements;
  } else {
    finalGlyphPlacements = rebuiltGlyphPlacements;
  }
  line.rebuiltGlyphPlacements = finalGlyphPlacements.slice();
  line.rebuiltAdvance = rebuiltGlyphData && Number.isFinite(Number(rebuiltGlyphData.totalAdvance))
    ? Number(rebuiltGlyphData.totalAdvance)
    : 0;
  const textLayerState = outputContainer.__pdfTextLayerState || null;
  const logicalHeight = Number(textLayerState && textLayerState.logicalHeight) || 0;
  const offsetX = Number(textLayerState && textLayerState.offsetX) || 0;
  const offsetY = Number(textLayerState && textLayerState.offsetY) || 0;
  let layer = null;
  if (finalGlyphPlacements.length) {
    layer = typeof window !== 'undefined'
      && window.__pdfEditDom
      && typeof window.__pdfEditDom.createEditedTextboxDomLayer === 'function'
        ? window.__pdfEditDom.createEditedTextboxDomLayer(line, {
            logicalHeight,
            offsetX,
            offsetY,
            zIndex: 7
          })
        : null;
  }
  if (!layer && !finalGlyphPlacements.length) {
    layer = await renderRebuiltTextboxCanvasLayer(outputContainer, line);
  }
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'custom-rebuilt-textbox-layer';
    layer.dataset.lineId = String(line.id);
    layer.style.position = 'absolute';
    layer.style.left = `${left}px`;
    layer.style.top = `${top}px`;
    layer.style.width = `${width}px`;
    layer.style.height = `${height}px`;
    layer.style.pointerEvents = 'none';
    layer.style.zIndex = '7';
    layer.style.overflow = 'visible';
    if (finalGlyphPlacements.length) {
      const svgLayer = renderTextboxRunsSvgLayer(
        {
          left,
          top,
          width,
          height,
          glyphPlacements: finalGlyphPlacements
        },
        {
          logicalHeight,
          offsetX,
          offsetY
        }
      );
      if (svgLayer) {
        svgLayer.style.left = '0';
        svgLayer.style.top = '0';
        svgLayer.style.width = `${width}px`;
        svgLayer.style.height = `${height}px`;
        svgLayer.style.zIndex = '0';
        svgLayer.style.pointerEvents = 'none';
        layer.appendChild(svgLayer);
      }
    }
  }
  if (!layer) return null;
  outputContainer.appendChild(layer);
  return layer;
}

function syncRebuiltTextboxOverlays(outputContainer) {
  if (!outputContainer) return;
  clearRebuiltTextboxOverlays(outputContainer);
  const lines = Array.isArray(outputContainer.__pdfTextLines) ? outputContainer.__pdfTextLines : [];
  for (const line of lines) {
    if (!line || typeof line.rebuiltText !== 'string' || !line.rebuiltText.length) continue;
    renderRebuiltTextboxOverlay(outputContainer, line);
    syncTextboxCanvasVisibility(outputContainer, line.id, true);
    syncRebuiltTextboxVisibility(outputContainer, line.id, !!line.hidden);
  }
}

async function renderTextRunsStageCanvas(stageCanvas, pageData, viewportWrapper, renderState, onlyRunIds = null, textCollector = null) {
  if (!stageCanvas) return null;
  const stageCtx = stageCanvas.getContext('2d', { alpha: true }) || stageCanvas.getContext('2d');
  if (!stageCtx) return null;
  const {
    width,
    height,
    logicalWidth,
    logicalHeight,
    pageRotation,
    originalWidth,
    scaleX,
    scaleY,
    offsetX,
    offsetY,
    tokens,
    fonts,
    tokenSource
  } = renderState || {};
  if (!(width > 0) || !(height > 0)) return null;
  stageCanvas.width = width;
  stageCanvas.height = height;
  const stagePaintResources = (typeof window !== 'undefined' && typeof window.preparePageImageResources === 'function')
    ? await window.preparePageImageResources(pageData, stageCtx)
    : null;
  stageCtx.imageSmoothingEnabled = true;
  if (stageCtx.imageSmoothingQuality) stageCtx.imageSmoothingQuality = 'high';
  stageCtx.setTransform(1, 0, 0, 1, 0, 0);
  stageCtx.clearRect(0, 0, stageCanvas.width, stageCanvas.height);
  const operatorGroupsByRunId = textCollector && Array.isArray(textCollector) ? new Map() : null;
  stageCtx.save();
  if (pageRotation === 90) {
    stageCtx.translate(0, stageCanvas.height);
    stageCtx.rotate(-Math.PI / 2);
    stageCtx.scale(scaleY, scaleX);
    stageCtx.scale(1, -1);
    stageCtx.translate(0, -originalWidth);
  } else if (pageRotation === 180) {
    stageCtx.translate(stageCanvas.width, stageCanvas.height);
    stageCtx.rotate(Math.PI);
    stageCtx.scale(scaleX, -scaleY);
  } else if (pageRotation === 270) {
    stageCtx.translate(0, stageCanvas.height);
    stageCtx.rotate(-Math.PI / 2);
    stageCtx.scale(scaleY, -scaleX);
  } else {
    stageCtx.translate(0, stageCanvas.height);
    stageCtx.scale(scaleX, -scaleY);
  }
  if (offsetX !== 0 || offsetY !== 0) {
    stageCtx.translate(-offsetX, -offsetY);
  }
  try {
    await processCommands(
      tokens,
      stageCtx,
      stageCanvas,
      fonts,
      stagePaintResources,
      textCollector,
      null,
      tokenSource,
      {
        layerMode: 'text',
        onlyRunIds: onlyRunIds && onlyRunIds.size ? onlyRunIds : null,
        operatorGroupsByRunId
      }
    );
  } finally {
    stageCtx.restore();
  }
  if (operatorGroupsByRunId && Array.isArray(textCollector) && textCollector.length) {
    for (const run of textCollector) {
      if (!run || !Number.isFinite(Number(run.sourceRunId))) continue;
      const groups = operatorGroupsByRunId.get(Number(run.sourceRunId));
      if (!groups || !groups.length) continue;
      run.operatorGroups = groups.slice();
    }
  }
  return stageCanvas;
}

async function renderTextboxRunsCanvas(targetCanvas, pageData, renderState, rect) {
  if (!targetCanvas || !rect || !renderState) return false;
  const {
    logicalHeight,
    pageRotation,
    scaleX,
    scaleY,
    offsetX,
    offsetY,
    tokens,
    fonts,
    tokenSource
  } = renderState;
  const onlyRunIds = new Set(Array.isArray(rect.sourceRunIds) ? rect.sourceRunIds : []);
  if (!onlyRunIds.size) return false;
  const widthPx = Math.max(1, Math.ceil((Number(rect.width) || 0) * scaleX));
  const heightPx = Math.max(1, Math.ceil((Number(rect.height) || 0) * scaleY));
  if (!(widthPx > 0) || !(heightPx > 0)) return false;
  const ctx = targetCanvas.getContext('2d', { alpha: true }) || targetCanvas.getContext('2d');
  if (!ctx) return false;
  targetCanvas.width = widthPx;
  targetCanvas.height = heightPx;
  ctx.clearRect(0, 0, widthPx, heightPx);
  if (pageRotation !== 0) {
    return false;
  }
  const paintResources = (typeof window !== 'undefined' && typeof window.preparePageImageResources === 'function')
    ? await window.preparePageImageResources(pageData, ctx)
    : null;
  ctx.imageSmoothingEnabled = true;
  if (ctx.imageSmoothingQuality) ctx.imageSmoothingQuality = 'high';
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, widthPx, heightPx);
  ctx.save();
  const left = Number(rect.left) || 0;
  const top = Number(rect.top) || 0;
  const height = Number(rect.height) || 0;
  const bottomPdf = logicalHeight - top - height;
  ctx.translate(0, targetCanvas.height);
  ctx.scale(scaleX, -scaleY);
  ctx.translate(-(offsetX + left), -(offsetY + bottomPdf));
  try {
    await processCommands(
      tokens,
      ctx,
      targetCanvas,
      fonts,
      paintResources,
      [],
      null,
      tokenSource,
      {
        layerMode: 'text',
        onlyRunIds
      }
    );
  } finally {
    ctx.restore();
  }
  return true;
}

function setTextboxCanvasHiddenState(layer, hidden) {
  if (!layer) return;
  const isHidden = !!hidden;
  layer.dataset.hidden = isHidden ? 'true' : 'false';
  layer.style.visibility = isHidden ? 'hidden' : 'visible';
}

function syncTextboxCanvasVisibility(outputContainer, lineId, hidden) {
  if (!outputContainer || lineId == null || typeof CSS === 'undefined' || typeof CSS.escape !== 'function') return false;
  const layer = outputContainer.querySelector(`${getTextboxLayerSelector()}[data-line-id="${CSS.escape(String(lineId))}"]`);
  if (!layer) return false;
  setTextboxCanvasHiddenState(layer, hidden);
  return true;
}

async function renderTextboxLayerCanvases(outputContainer, sourceCanvas, textboxRects, scaleX, scaleY, isolatedRenderFactory = null, renderState = null) {
  if (!outputContainer || !sourceCanvas || !Array.isArray(textboxRects) || !textboxRects.length) return [];
  clearTextboxLayerCanvases(outputContainer);
  const created = [];
  for (let i = 0; i < textboxRects.length; i++) {
    const rect = textboxRects[i];
    const left = Math.max(0, Number(rect && rect.left) || 0);
    const top = Math.max(0, Number(rect && rect.top) || 0);
    const width = Math.max(0, Number(rect && rect.width) || 0);
    const height = Math.max(0, Number(rect && rect.height) || 0);
    if (!(width > 0.5 && height > 0.5)) continue;
    const hidden = !!(rect && rect.hidden);
    const sx = Math.max(0, Math.floor(left * scaleX));
    const sy = Math.max(0, Math.floor(top * scaleY));
    const sw = Math.max(1, Math.ceil(width * scaleX));
    const sh = Math.max(1, Math.ceil(height * scaleY));
    let layer = renderTextboxRunsSvgLayer(rect, renderState);
    if (!layer) {
      layer = document.createElement('canvas');
      layer.className = 'custom-textbox-layer';
      layer.style.position = 'absolute';
      layer.style.left = `${left}px`;
      layer.style.top = `${top}px`;
      layer.style.width = `${width}px`;
      layer.style.height = `${height}px`;
      layer.style.pointerEvents = 'none';
      layer.style.zIndex = '4';
      layer.width = sw;
      layer.height = sh;
      const ctx = layer.getContext('2d', { alpha: true }) || layer.getContext('2d');
      if (!ctx) continue;
      ctx.clearRect(0, 0, sw, sh);
      let renderedDirectly = false;
      if (typeof isolatedRenderFactory === 'function') {
        renderedDirectly = !!(await isolatedRenderFactory(layer, rect));
      }
      if (!renderedDirectly) {
        if (sourceCanvas) {
          ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
        }
      } else {
        layer.style.imageRendering = 'auto';
      }
    }
    layer.classList.add('custom-textbox-layer');
    layer.dataset.renderRole = 'textbox';
    layer.dataset.textboxIndex = String(i);
    if (rect && rect.lineId != null) {
      layer.dataset.lineId = String(rect.lineId);
    }
    if (rect && typeof rect.text === 'string' && rect.text) {
      layer.dataset.text = rect.text;
    }
    setTextboxCanvasHiddenState(layer, hidden);
    outputContainer.appendChild(layer);
    created.push(layer);
  }
  return created;
}

function buildStableTextLineObjects(model) {
  const empty = [];
  if (!model || !Array.isArray(model.runs) || !model.runs.length) return empty;
  const chars = Array.isArray(model.chars) ? model.chars : [];
  const runs = model.runs
    .filter((run) => run && !run.__editorHidden && typeof run.text === 'string' && run.text.trim().length)
    .slice()
    .sort((a, b) => {
      const dy = (Number(a.y) || 0) - (Number(b.y) || 0);
      if (Math.abs(dy) > 6) return dy;
      return (Number(a.x) || 0) - (Number(b.x) || 0);
    });
  if (!runs.length) return empty;
  const heights = runs
    .map((run) => Number(run.fontSize))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const medianHeight = heights.length
    ? (heights[Math.floor((heights.length - 1) / 2)] + heights[Math.floor(heights.length / 2)]) * 0.5
    : 12;
  const lineTol = Math.max(3, Math.min(20, medianHeight * 0.55));
  const lines = [];
  let current = null;
  const finalize = () => {
    if (!current || !current.runs.length) return;
    current.runs.sort((a, b) => (Number(a.x) || 0) - (Number(b.x) || 0));
    current.text = composeTextFromCharRuns(current.runs);
    if (!current.text.trim().length) {
      current = null;
      return;
    }
    current.runIds = current.runs
      .map((run) => Number(run.id))
      .filter((v) => Number.isFinite(v));
    current.sourceRunIds = current.runs
      .map((run) => Number(run.sourceRunId))
      .filter((v) => Number.isFinite(v));
    current.primarySourceRunId = current.sourceRunIds.length ? current.sourceRunIds[0] : null;
    current.hidden = false;
    current.charIds = current.runs.flatMap((run) => Array.isArray(run.charIds) ? run.charIds : []);
    current.glyphPlacements = current.runs.flatMap((run) => Array.isArray(run.glyphPlacements) ? run.glyphPlacements : []);
    current.operatorGroups = Array.from(new Set(current.runs.flatMap((run) => Array.isArray(run.operatorGroups) ? run.operatorGroups : [])));
    const directionRuns = current.runs.filter((run) => Number.isFinite(Number(run.ux)) && Number.isFinite(Number(run.uy)));
    if (directionRuns.length) {
      const ux = directionRuns.reduce((sum, run) => sum + Number(run.ux || 0), 0) / directionRuns.length;
      const uy = directionRuns.reduce((sum, run) => sum + Number(run.uy || 0), 0) / directionRuns.length;
      current.rotationDeg = Math.atan2(uy, ux) * (180 / Math.PI);
    } else {
      current.rotationDeg = 0;
    }
    const lineChars = chars.filter((ch) => current.runIds.includes(Number(ch && ch.runId)) && ch && ch.rect);
    if (lineChars.length) {
      const left = Math.min(...lineChars.map((ch) => Number(ch.rect.left) || 0));
      const top = Math.min(...lineChars.map((ch) => Number(ch.rect.top) || 0));
      const right = Math.max(...lineChars.map((ch) => Number(ch.rect.right) || 0));
      const bottom = Math.max(...lineChars.map((ch) => Number(ch.rect.bottom) || 0));
      current.left = left;
      current.top = top;
      current.width = Math.max(0, right - left);
      current.height = Math.max(0, bottom - top);
    } else {
      current.left = current.x;
      current.top = current.y - 12;
      current.width = 1;
      current.height = 16;
    }
    lines.push(current);
    current = null;
  };
  for (const run of runs) {
    const y = Number(run.y) || 0;
    if (!current || Math.abs(y - current.y) > lineTol) {
      finalize();
      current = {
        id: `line-${lines.length}`,
        y,
        x: Number(run.x) || 0,
        runs: [run]
      };
    } else {
      current.runs.push(run);
      current.y = ((current.y * (current.runs.length - 1)) + y) / current.runs.length;
      current.x = Math.min(current.x, Number(run.x) || 0);
    }
  }
  finalize();
  return lines;
}

function cloneFontCacheForTextLines(fontCache) {
  if (!fontCache || typeof fontCache !== 'object') return null;
  if (fontCache instanceof Map) {
    return new Map(fontCache);
  }
  return { ...fontCache };
}

function getTextboxRectsFromStableLines(lines) {
  if (!Array.isArray(lines)) return [];
  return lines
    .filter((line) => line)
    .map((line) => ({
      left: Number(line.left) || 0,
      top: Number(line.top) || 0,
      width: Number(line.width) || 0,
      height: Number(line.height) || 0,
      text: String(line.text || ''),
      hidden: !!line.hidden,
      runIds: Array.isArray(line.runIds) ? line.runIds.slice() : [],
      sourceRunIds: Array.isArray(line.sourceRunIds) ? line.sourceRunIds.slice() : [],
      glyphPlacements: Array.isArray(line.glyphPlacements) ? line.glyphPlacements.map((glyph) => ({
        charId: glyph.charId,
        matrix: Array.isArray(glyph.matrix) ? glyph.matrix.slice(0, 6) : null,
        color: glyph.color || null
      })).filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) : [],
      operatorGroups: Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : [],
      lineId: line.id
    }))
    .filter((rect) => rect.width > 0.5 && rect.height > 0.5);
}

function escapePdfLiteralString(value) {
  const text = String(value == null ? '' : value);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i) & 0xFF;
    if (code === 0x28) out += '\\(';
    else if (code === 0x29) out += '\\)';
    else if (code === 0x5C) out += '\\\\';
    else if (code >= 0x20 && code <= 0x7E) out += String.fromCharCode(code);
    else out += `\\${code.toString(8).padStart(3, '0')}`;
  }
  return out;
}

function unescapePdfLiteralString(value) {
  const text = String(value == null ? '' : value);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i++;
    if (i >= text.length) break;
    const next = text[i];
    if (/[0-7]/.test(next)) {
      let oct = next;
      while (i + 1 < text.length && oct.length < 3 && /[0-7]/.test(text[i + 1])) {
        i++;
        oct += text[i];
      }
      out += String.fromCharCode(parseInt(oct, 8) & 0xFF);
      continue;
    }
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else out += next;
  }
  return out;
}

function decodePdfLiteralStringToBytes(value) {
  const text = String(value == null ? '' : value);
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\') {
      bytes.push(text.charCodeAt(i) & 0xFF);
      continue;
    }
    i++;
    if (i >= text.length) break;
    const next = text[i];
    if (/[0-7]/.test(next)) {
      let oct = next;
      while (i + 1 < text.length && oct.length < 3 && /[0-7]/.test(text[i + 1])) {
        i++;
        oct += text[i];
      }
      bytes.push(parseInt(oct, 8) & 0xFF);
      continue;
    }
    if (next === 'n') bytes.push(0x0A);
    else if (next === 'r') bytes.push(0x0D);
    else if (next === 't') bytes.push(0x09);
    else if (next === 'b') bytes.push(0x08);
    else if (next === 'f') bytes.push(0x0C);
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && text[i + 1] === '\n') i++;
    } else {
      bytes.push(next.charCodeAt(0) & 0xFF);
    }
  }
  return bytes;
}

function escapePdfLiteralBytes(bytes) {
  let out = '';
  const src = Array.isArray(bytes) ? bytes : [];
  for (let i = 0; i < src.length; i++) {
    const code = Number(src[i]) & 0xFF;
    if (code === 0x28) out += '\\(';
    else if (code === 0x29) out += '\\)';
    else if (code === 0x5C) out += '\\\\';
    else if (code >= 0x20 && code <= 0x7E) out += String.fromCharCode(code);
    else out += `\\${code.toString(8).padStart(3, '0')}`;
  }
  return out;
}

function getLinePdfFontForRebuild(line) {
  const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
  const fontName = primaryRun && primaryRun.font;
  const fontCache = line && line.__pdfFontCache;
  if (!fontName || !fontCache || typeof fontCache !== 'object') return null;
  if (fontCache instanceof Map) {
    const entry = fontCache.get(fontName);
    return entry && entry.pdf ? entry.pdf : null;
  }
  const entry = fontCache[fontName];
  return entry && entry.pdf ? entry.pdf : null;
}

function splitSerializedTextToken(tokenText, bytesPerChar) {
  const token = String(tokenText || '').trim();
  const bpc = Math.max(1, Number(bytesPerChar) || 1);
  if (!token) return [];
  if (token.startsWith('<') && token.endsWith('>')) {
    let hex = token.slice(1, -1).replace(/\s+/g, '');
    if (hex.length % 2 === 1) hex += '0';
    const bytes = [];
    for (let i = 0; i < hex.length; i += 2) {
      bytes.push(parseInt(hex.slice(i, i + 2), 16) & 0xFF);
    }
    const parts = [];
    for (let i = 0; i < bytes.length; i += bpc) {
      const chunk = bytes.slice(i, i + bpc);
      if (!chunk.length) continue;
      parts.push(`<${chunk.map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join('')}>`);
    }
    return parts;
  }
  if (token.startsWith('(') && token.endsWith(')')) {
    const bytes = decodePdfLiteralStringToBytes(token.slice(1, -1));
    const parts = [];
    for (let i = 0; i < bytes.length; i += bpc) {
      const chunk = bytes.slice(i, i + bpc);
      if (!chunk.length) continue;
      parts.push(`(${escapePdfLiteralBytes(chunk)})`);
    }
    return parts;
  }
  return [];
}

function extractSerializedTextTokensFromShowBlock(block) {
  const text = String(block || '').trim();
  if (!text) return [];
  if (text.endsWith('Tj') || text.endsWith("'") || text.endsWith('"')) {
    const m = text.match(/(\((?:\\.|[^\\)])*\)|<[\dA-Fa-f\s]+>)/);
    return m ? [m[1]] : [];
  }
  if (!text.endsWith('TJ')) return [];
  const bracketStart = text.indexOf('[');
  const bracketEnd = text.lastIndexOf(']');
  if (bracketStart < 0 || bracketEnd <= bracketStart) return [];
  const body = text.slice(bracketStart + 1, bracketEnd);
  const tokens = [];
  const re = /\((?:\\.|[^\\)])*\)|<[\dA-Fa-f\s]+>/g;
  let match;
  while ((match = re.exec(body))) {
    tokens.push(match[0]);
  }
  return tokens;
}

function buildEncodedTokenPoolsForLine(line) {
  const originalText = String((line && line.__originalTextForRebuild) || (line && line.text) || '');
  const groups = getOriginalOperatorGroupsForRebuild(line);
  if (!originalText || !groups.length) return null;
  const pdfFont = getLinePdfFontForRebuild(line);
  const bytesPerChar = Math.max(1,
    (typeof window !== 'undefined' && typeof window.bytesPerCharForFont === 'function' && pdfFont)
      ? Number(window.bytesPerCharForFont(pdfFont)) || 1
      : Number(pdfFont && pdfFont.bytesPerChar) || 1
  );
  const encodedTokens = [];
  for (const block of groups) {
    if (!isTextboxTextShowOperatorBlock(block)) continue;
    const rawTokens = extractSerializedTextTokensFromShowBlock(block);
    for (const rawToken of rawTokens) {
      const pieces = splitSerializedTextToken(rawToken, bytesPerChar);
      for (const piece of pieces) {
        encodedTokens.push(piece);
      }
    }
  }
  if (!encodedTokens.length) return null;
  const pools = new Map();
  const chars = Array.from(originalText);
  let tokenIndex = 0;
  for (const ch of chars) {
    if (tokenIndex >= encodedTokens.length) break;
    const token = encodedTokens[tokenIndex++];
    const list = pools.get(ch) || [];
    list.push(token);
    pools.set(ch, list);
  }
  return pools.size ? pools : null;
}

function buildEncodedTokenSequenceForLine(line) {
  const groups = getOriginalOperatorGroupsForRebuild(line);
  if (!groups.length) return [];
  const pdfFont = getLinePdfFontForRebuild(line);
  const bytesPerChar = Math.max(1,
    (typeof window !== 'undefined' && typeof window.bytesPerCharForFont === 'function' && pdfFont)
      ? Number(window.bytesPerCharForFont(pdfFont)) || 1
      : Number(pdfFont && pdfFont.bytesPerChar) || 1
  );
  const encodedTokens = [];
  for (const block of groups) {
    if (!isTextboxTextShowOperatorBlock(block)) continue;
    const rawTokens = extractSerializedTextTokensFromShowBlock(block);
    for (const rawToken of rawTokens) {
      const pieces = splitSerializedTextToken(rawToken, bytesPerChar);
      for (const piece of pieces) {
        encodedTokens.push(piece);
      }
    }
  }
  return encodedTokens;
}

function getPdfBytesPerCharForLine(line) {
  const pdfFont = getLinePdfFontForRebuild(line);
  return Math.max(1,
    (typeof window !== 'undefined' && typeof window.bytesPerCharForFont === 'function' && pdfFont)
      ? Number(window.bytesPerCharForFont(pdfFont)) || 1
      : Number(pdfFont && pdfFont.bytesPerChar) || 1
  );
}

function trimLastSerializedTextTokenInBlock(block, bytesPerChar) {
  const text = String(block || '');
  const matches = [];
  const re = /\((?:\\.|[^\\)])*\)|<[\dA-Fa-f\s]+>/g;
  let match;
  while ((match = re.exec(text))) {
    matches.push({
      token: match[0],
      index: match.index
    });
  }
  if (!matches.length) return text;
  const last = matches[matches.length - 1];
  const pieces = splitSerializedTextToken(last.token, bytesPerChar);
  if (!pieces.length) return text;
  const trimmed = mergeSerializedTextTokens(pieces.slice(0, -1)) || '';
  return text.slice(0, last.index) + trimmed + text.slice(last.index + last.token.length);
}

function mergeSerializedTextTokens(tokens) {
  const parts = Array.isArray(tokens) ? tokens.filter((token) => typeof token === 'string' && token.trim()) : [];
  if (!parts.length) return null;
  const allHex = parts.every((token) => token.startsWith('<') && token.endsWith('>'));
  if (allHex) {
    return `<${parts.map((token) => token.slice(1, -1).replace(/\s+/g, '')).join('')}>`;
  }
  const allLiteral = parts.every((token) => token.startsWith('(') && token.endsWith(')'));
  if (allLiteral) {
    const mergedBytes = [];
    for (const token of parts) {
      mergedBytes.push(...decodePdfLiteralStringToBytes(token.slice(1, -1)));
    }
    return `(${escapePdfLiteralBytes(mergedBytes)})`;
  }
  return null;
}

function extractTextboxTextFromOperatorGroups(groups) {
  if (!Array.isArray(groups) || !groups.length) return '';
  let out = '';
  const appendText = (segment, needsLeadingSpace = false) => {
    const text = String(segment || '');
    if (!text) return;
    if (needsLeadingSpace && out && !/\s$/.test(out) && !/^\s/.test(text)) {
      out += ' ';
    }
    out += text;
  };
  const literalRe = /\(((?:\\.|[^\\)])*)\)|<([0-9A-Fa-f\s]+)>|(-?\d*\.?\d+(?:[eE][+-]?\d+)?)/g;
  for (const block of groups) {
    if (typeof block !== 'string' || !isTextboxTextShowOperatorBlock(block)) continue;
    let pendingGapSpace = false;
    let match;
    while ((match = literalRe.exec(block))) {
      if (match[1] != null) {
        appendText(unescapePdfLiteralString(match[1] || ''), pendingGapSpace);
        pendingGapSpace = false;
        continue;
      }
      if (match[2] != null) {
        // Hex strings often represent encoded glyph bytes. Do not decode them here,
        // but preserve a pending word-gap before the next decodable segment.
        if (pendingGapSpace && out && !/\s$/.test(out)) {
          out += ' ';
        }
        pendingGapSpace = false;
        continue;
      }
      const adjust = Number(match[3]);
      if (Number.isFinite(adjust) && adjust <= -120) {
        pendingGapSpace = true;
      }
    }
  }
  return out;
}

if (typeof window !== 'undefined') {
  window.__pdfExtractTextboxTextFromOperators = extractTextboxTextFromOperatorGroups;
}

function shouldPreferOperatorExtractedText(extractedText, fallbackText) {
  const extracted = String(extractedText || '');
  const fallback = String(fallbackText || '');
  if (!extracted) return false;
  if (!fallback) return true;
  const controlChars = extracted.match(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g) || [];
  if (controlChars.length > 0) return false;
  const extractedSpaces = (extracted.match(/\s/g) || []).length;
  const fallbackSpaces = (fallback.match(/\s/g) || []).length;
  if (fallbackSpaces > extractedSpaces + 1) return false;
  const extractedWordCount = extracted.trim() ? extracted.trim().split(/\s+/).length : 0;
  const fallbackWordCount = fallback.trim() ? fallback.trim().split(/\s+/).length : 0;
  if (fallbackWordCount > extractedWordCount + 1) return false;
  return true;
}

if (typeof window !== 'undefined') {
  window.__pdfShouldPreferOperatorExtractedText = shouldPreferOperatorExtractedText;
}

function normalizeTextboxEditableText(value) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/g, '');
}

if (typeof window !== 'undefined') {
  window.__pdfNormalizeTextboxEditableText = normalizeTextboxEditableText;
}

function parseCssColorToPdfRgb(color) {
  if (typeof color !== 'string' || !color.trim()) return null;
  const value = color.trim();
  const hex = value.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const raw = hex[1];
    return [
      parseInt(raw.slice(0, 2), 16) / 255,
      parseInt(raw.slice(2, 4), 16) / 255,
      parseInt(raw.slice(4, 6), 16) / 255
    ];
  }
  const rgb = value.match(/^rgba?\(([^)]+)\)$/i);
  if (rgb) {
    const parts = rgb[1].split(',').map((part) => Number(part.trim()));
    if (parts.length >= 3 && parts.slice(0, 3).every((v) => Number.isFinite(v))) {
      return [parts[0] / 255, parts[1] / 255, parts[2] / 255];
    }
  }
  return null;
}

function formatPdfNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function isTextboxTextShowOperatorBlock(block) {
  if (typeof block !== 'string') return false;
  const trimmed = block.trim();
  return /\b(?:Tj|TJ)\s*$/.test(trimmed) || /(?:'|")\s*$/.test(trimmed);
}

function hasTextboxTextPositioningOperator(groups) {
  if (!Array.isArray(groups) || !groups.length) return false;
  return groups.some((block) => {
    const trimmed = String(block || '').trim();
    return /\b(?:Tm|Td|TD|T\*)\s*$/.test(trimmed);
  });
}

function getTextboxTextShowOperatorKind(block) {
  const trimmed = String(block || '').trim();
  if (/\bTj\s*$/.test(trimmed)) return 'Tj';
  if (/\bTJ\s*$/.test(trimmed)) return 'TJ';
  if (/'\s*$/.test(trimmed)) return "'";
  if (/"\s*$/.test(trimmed)) return '"';
  return 'TJ';
}

function rebuildTextboxOperatorBlocks(line, editedText) {
  const groups = getOriginalOperatorGroupsForRebuild(line);
  const originalText = String((line && line.__originalTextForRebuild) || (line && line.text) || '');
  if (groups.length && originalText && String(editedText || '').startsWith(originalText) && String(editedText || '').length > originalText.length) {
    const suffix = String(editedText || '').slice(originalText.length);
    const rebuilt = groups.slice();
    const lastShowBlock = groups.filter((block) => isTextboxTextShowOperatorBlock(block)).slice(-1)[0] || '';
    const encodedTokenPools = buildEncodedTokenPoolsForLine(line);
    const encodedTokenIndexes = new Map();
    const buildSuffixShowOp = (text, templateBlock = '') => {
      const chars = Array.from(String(text || ''));
      if (!chars.length) return null;
      const operatorKind = getTextboxTextShowOperatorKind(templateBlock);
      const serialized = chars.map((ch) => {
        if (encodedTokenPools && encodedTokenPools.has(ch)) {
          const pool = encodedTokenPools.get(ch);
          const nextIndex = encodedTokenIndexes.get(ch) || 0;
          const token = pool[nextIndex % pool.length];
          encodedTokenIndexes.set(ch, nextIndex + 1);
          return token;
        }
        return `(${escapePdfLiteralString(ch)})`;
      });
      const merged = mergeSerializedTextTokens(serialized);
      if (operatorKind === 'Tj' || operatorKind === "'" || operatorKind === '"') {
        return `${merged || serialized.join('')} ${operatorKind}`;
      }
      return merged ? `[${merged}] TJ` : `[${serialized.join(' ')}] TJ`;
    };
    const suffixOp = buildSuffixShowOp(suffix, lastShowBlock);
    if (suffixOp) {
      rebuilt.push(suffixOp);
    }
    const hasColorSetup = rebuilt.some((block) => typeof block === 'string' && /\b(?:rg|g|k|sc|scn|SC|SCN)\s*$/.test(block.trim()));
    if (!hasColorSetup) {
      const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
      const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '');
      if (rgb) {
        rebuilt.unshift(`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`);
      }
    }
    return rebuilt;
  }
  if (groups.length && originalText && String(editedText || '') === originalText.slice(0, -1)) {
    const showIndexes = groups
      .map((block, index) => isTextboxTextShowOperatorBlock(block) ? index : -1)
      .filter((index) => index >= 0);
    if (showIndexes.length) {
      const rebuilt = groups.slice();
      const lastShowIndex = showIndexes[showIndexes.length - 1];
      rebuilt[lastShowIndex] = trimLastSerializedTextTokenInBlock(rebuilt[lastShowIndex], getPdfBytesPerCharForLine(line));
      const hasColorSetup = rebuilt.some((block) => typeof block === 'string' && /\b(?:rg|g|k|sc|scn|SC|SCN)\s*$/.test(block.trim()));
      if (!hasColorSetup) {
        const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
        const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '');
        if (rgb) {
          rebuilt.unshift(`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`);
        }
      }
      return rebuilt;
    }
  }
  const encodedTokenPools = buildEncodedTokenPoolsForLine(line);
  const encodedTokenSequence = buildEncodedTokenSequenceForLine(line);
  const encodedTokenIndexes = new Map();
  let encodedTokenCursor = 0;
  const sourceCharsForTokenReuse = Array.from(originalText);
  const editedCharsForTokenReuse = Array.from(String(editedText || ''));
  const allowSimpleLiteralFallback = isSimpleSingleBytePdfFontForRebuild(line);
  const buildRebuiltShowOp = (text, templateBlock = '') => {
    const nextSerializedToken = (ch) => {
      const sourceIndex = getMappedSourceCharIndex(sourceCharsForTokenReuse, editedCharsForTokenReuse, encodedTokenCursor);
      const sourceChar = sourceCharsForTokenReuse[sourceIndex] || '';
      if (allowSimpleLiteralFallback && ch !== sourceChar) {
        encodedTokenCursor++;
        return `(${escapePdfLiteralString(ch)})`;
      }
      if (encodedTokenCursor < encodedTokenSequence.length) {
        const token = encodedTokenSequence[encodedTokenCursor++];
        if (typeof token === 'string' && token.trim()) {
          return token;
        }
      }
      if (encodedTokenPools && encodedTokenPools.has(ch)) {
        const pool = encodedTokenPools.get(ch);
        const nextIndex = encodedTokenIndexes.get(ch) || 0;
        const token = pool[nextIndex % pool.length];
        encodedTokenIndexes.set(ch, nextIndex + 1);
        return token;
      }
      return `(${escapePdfLiteralString(ch)})`;
    };
    const chars = Array.from(String(text || ''));
    if (!chars.length) return null;
    const operatorKind = getTextboxTextShowOperatorKind(templateBlock);
    const serialized = chars.map((ch) => nextSerializedToken(ch));
    const merged = mergeSerializedTextTokens(serialized);
    if (operatorKind === 'Tj' || operatorKind === "'" || operatorKind === '"') {
      const payload = merged || serialized.join('');
      return `${payload} ${operatorKind}`;
    }
    return merged ? `[${merged}] TJ` : `[${serialized.join('')}] TJ`;
  };
  const firstShowBlock = groups.find((block) => isTextboxTextShowOperatorBlock(block)) || '';
  const rebuiltShowOp = buildRebuiltShowOp(editedText, firstShowBlock);
  if (!groups.length) return [rebuiltShowOp];
  const originalRuns = Array.isArray(line && line.__originalRunsForRebuild)
    ? line.__originalRunsForRebuild
    : (Array.isArray(line && line.runs) ? line.runs : []);
  const segmentLengths = originalRuns
    .map((run) => Array.from(String((run && run.text) || '')).length)
    .filter((len) => len > 0);
  const showIndexes = groups
    .map((block, index) => isTextboxTextShowOperatorBlock(block) ? index : -1)
    .filter((index) => index >= 0);
  const editedChars = Array.from(String(editedText || ''));
  const rebuiltSegments = [];
  if (showIndexes.length > 1 && segmentLengths.length && editedText === originalText) {
    let cursor = 0;
    for (let i = 0; i < showIndexes.length; i++) {
      const remainingChars = editedChars.length - cursor;
      const remainingSlots = showIndexes.length - i;
      if (remainingChars <= 0) {
        rebuiltSegments.push(null);
        continue;
      }
      const targetLen = i < segmentLengths.length - 1
        ? Math.min(segmentLengths[i], remainingChars)
        : remainingChars;
      const safeLen = remainingSlots === 1
        ? remainingChars
        : Math.max(0, Math.min(targetLen, remainingChars));
      rebuiltSegments.push(editedChars.slice(cursor, cursor + safeLen).join(''));
      cursor += safeLen;
    }
  }
  const rebuilt = [];
  let inserted = false;
  let showCursor = 0;
  for (const block of groups) {
    if (isTextboxTextShowOperatorBlock(block)) {
      const replacement = rebuiltSegments.length
        ? (rebuiltSegments[showCursor] ? buildRebuiltShowOp(rebuiltSegments[showCursor], block) : null)
        : (!inserted ? rebuiltShowOp : null);
      showCursor++;
      if (replacement) {
        rebuilt.push(replacement);
        inserted = true;
      }
      continue;
    }
    rebuilt.push(block);
  }
  const hasColorSetup = rebuilt.some((block) => typeof block === 'string' && /\b(?:rg|g|k|sc|scn|SC|SCN)\s*$/.test(block.trim()));
  if (!hasColorSetup) {
    const primaryRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    const rgb = parseCssColorToPdfRgb((primaryRun && primaryRun.color) || '');
    if (rgb) {
      rebuilt.unshift(`${formatPdfNumber(rgb[0])} ${formatPdfNumber(rgb[1])} ${formatPdfNumber(rgb[2])} rg`);
    }
  }
  if (!inserted) rebuilt.push(rebuiltShowOp);
  return rebuilt;
}

function getLineDirection(line) {
  const runs = Array.isArray(line && line.runs) ? line.runs : [];
  const directional = runs.filter((run) => Number.isFinite(Number(run && run.ux)) && Number.isFinite(Number(run && run.uy)));
  if (directional.length) {
    const ux = directional.reduce((sum, run) => sum + Number(run.ux || 0), 0) / directional.length;
    const uy = directional.reduce((sum, run) => sum + Number(run.uy || 0), 0) / directional.length;
    const len = Math.hypot(ux, uy) || 1;
    return { ux: ux / len, uy: uy / len };
  }
  const rotationDeg = Number.isFinite(Number(line && line.rotationDeg)) ? Number(line.rotationDeg) : 0;
  const rad = rotationDeg * (Math.PI / 180);
  return { ux: Math.cos(rad), uy: Math.sin(rad) };
}

function getRebuiltLineSelectionChars(container, line, text) {
  if (!line || typeof text !== 'string' || !text.length) return [];
  const primaryRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
  const fontSize = Math.max(1, Number(primaryRun && primaryRun.fontSize) || Math.max(12, Number(line.height) || 12));
  const ascentRatio = Number(primaryRun && primaryRun.ascentRatio);
  const descentRatio = Number(primaryRun && primaryRun.descentRatio);
  const ascent = fontSize * (Number.isFinite(ascentRatio) && ascentRatio > 0 ? ascentRatio : 0.8);
  const descent = fontSize * (Number.isFinite(descentRatio) && descentRatio > 0 ? descentRatio : 0.2);
  const { ux, uy } = getLineDirection(line);
  const nx = -uy;
  const ny = ux;
  const state = (container && container.__pdfTextLayerState) || {};
  const logicalHeight = Number(state.logicalHeight)
    || Number(container && container.dataset && container.dataset.pageHeight)
    || 0;
  const offsetX = Number(state.offsetX) || 0;
  const offsetY = Number(state.offsetY) || 0;
  const placements = Array.isArray(line.rebuiltGlyphPlacements) && line.rebuiltGlyphPlacements.length
    ? line.rebuiltGlyphPlacements
    : (Array.isArray(line.glyphPlacements) ? line.glyphPlacements : []);
  const firstPlacement = placements.find((glyph) => glyph && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) || null;
  const startX = firstPlacement ? ((Number(firstPlacement.matrix[4]) || 0) - offsetX) : (Number(line.left) || 0);
  const startY = firstPlacement
    ? (logicalHeight + offsetY - (Number(firstPlacement.matrix[5]) || 0))
    : ((Number(line.top) || 0) + (Number(line.height) || fontSize) * 0.75);
  const editedChars = Array.from(text);
  const advanceTotal = Math.max(1, Number(line.rebuiltAdvance) || 0, Math.abs(Number(line.width) || 0));
  const weightForChar = (ch) => {
    if (ch === ' ') return 0.45;
    if (/[ilI\.,:;!'`|]/.test(ch)) return 0.35;
    if (/[mwMW@#%&QBODHNU]/.test(ch)) return 1.2;
    return 1;
  };
  const weights = editedChars.map(weightForChar);
  const totalWeight = weights.reduce((sum, w) => sum + w, 0) || editedChars.length || 1;
  const chars = [];
  let cursor = 0;
  for (let i = 0; i < editedChars.length; i++) {
    const ch = editedChars[i];
    const adv = advanceTotal * (weights[i] / totalWeight);
    const a0 = cursor;
    const a1 = cursor + adv;
    cursor = a1;
    const sx0 = startX + ux * a0;
    const sy0 = startY + uy * a0;
    const sx1 = startX + ux * a1;
    const sy1 = startY + uy * a1;
    const p1 = { x: sx0 - nx * ascent, y: sy0 - ny * ascent };
    const p2 = { x: sx1 - nx * ascent, y: sy1 - ny * ascent };
    const p3 = { x: sx1 + nx * descent, y: sy1 + ny * descent };
    const p4 = { x: sx0 + nx * descent, y: sy0 + ny * descent };
    let left = Math.min(p1.x, p2.x, p3.x, p4.x);
    let right = Math.max(p1.x, p2.x, p3.x, p4.x);
    let top = Math.min(p1.y, p2.y, p3.y, p4.y);
    let bottom = Math.max(p1.y, p2.y, p3.y, p4.y);
    const minW = Math.max(0.5, Math.min(8, fontSize * 0.08));
    const minH = Math.max(1.5, Math.min(24, fontSize * 0.9));
    if ((right - left) < minW) {
      const cx = (left + right) * 0.5;
      left = cx - minW * 0.5;
      right = cx + minW * 0.5;
    }
    if ((bottom - top) < minH) {
      const cy = (top + bottom) * 0.5;
      top = cy - minH * 0.5;
      bottom = cy + minH * 0.5;
    }
    chars.push({
      index: i,
      ch,
      rect: {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top
      }
    });
  }
  return chars;
}

function applyRebuiltTextboxSelectionPatch(container, line, editedText) {
  if (!container || !line || !line.id) return false;
  if (!(container.__editorV2SelectionPatches instanceof Map)) {
    container.__editorV2SelectionPatches = new Map();
  }
  const patch = {
    targetRunIds: Array.isArray(line.runIds) ? line.runIds.slice() : [],
    targetSourceRunIds: Array.isArray(line.sourceRunIds) ? line.sourceRunIds.slice() : [],
    primaryRunId: Array.isArray(line.runIds) && line.runIds.length ? Number(line.runIds[0]) : null,
    primarySourceRunId: Number.isFinite(Number(line.primarySourceRunId)) ? Number(line.primarySourceRunId) : null,
    text: String(editedText || ''),
    chars: getRebuiltLineSelectionChars(container, line, String(editedText || ''))
  };
  container.__editorV2SelectionPatches.set(String(line.id), patch);
  if (container.__pdfTextSelectionModel) {
    applyEditorSelectionPatches(container, container.__pdfTextSelectionModel);
  }
  return true;
}

async function rerenderDedicatedTextLayer(container) {
  if (!container || typeof window === 'undefined' || typeof window.renderPage !== 'function') return null;
  const state = container.__pdfTextLayerState;
  if (!state || !state.pageData) return null;
  const stageCanvas = document.createElement('canvas');
  const pageData = {
    ...state.pageData,
    layerMode: 'text'
  };
  const result = await window.renderPage(pageData, stageCanvas, state.viewportWrapper || null);
  const model = container.__pdfTextSelectionModel || null;
  const pageWidth = Number(model && model.pageWidth) || Number(container.dataset.pageWidth) || 0;
  const pageHeight = Number(model && model.pageHeight) || Number(container.dataset.pageHeight) || 0;
  const textboxRects = getTextboxRectsFromStableLines(container.__pdfTextLines);
  if (pageWidth > 0 && pageHeight > 0 && stageCanvas.width > 0 && stageCanvas.height > 0) {
    const pageData = {
      ...state.pageData,
      layerMode: 'text'
    };
    const pageRotation = Number(pageData && pageData.pageRotation) || 0;
    const originalWidth = Number(pageData && pageData.originalWidth) || pageWidth;
    const renderState = {
      width: stageCanvas.width,
      height: stageCanvas.height,
      logicalWidth: pageWidth,
      logicalHeight: pageHeight,
      pageRotation,
      originalWidth,
      scaleX: stageCanvas.width / pageWidth,
      scaleY: stageCanvas.height / pageHeight,
      offsetX: Number((pageData && pageData.pageBox && pageData.pageBox[0]) || 0),
      offsetY: Number((pageData && pageData.pageBox && pageData.pageBox[1]) || 0),
      tokens: tokenizer(
        typeof pageData.content === 'string' ? pageData.content : (pageData && pageData.contentText) || '',
        pageData && pageData.contentBytes
      ),
      fonts: buildFontMapFromCache(pageData.fontCache),
      tokenSource: typeof pageData.content === 'string' ? pageData.content : (pageData && pageData.contentText) || ''
    };
    await renderTextboxLayerCanvases(
      container,
      stageCanvas,
      textboxRects,
      stageCanvas.width / pageWidth,
      stageCanvas.height / pageHeight,
      async (layer, rect) => {
        return renderTextboxRunsCanvas(layer, pageData, renderState, rect);
      },
      {
        logicalHeight: pageHeight,
        offsetX: renderState.offsetX,
        offsetY: renderState.offsetY
      }
    );
    syncRebuiltTextboxOverlays(container);
  }
  return result;
}

function renderCustomSelection(layer, selectionData) {
  if (!layer) return;
  const overlay = ensureCustomSelectionOverlay(layer);
  if (!overlay) return;
  overlay.innerHTML = '';
  const rectsIn = selectionData && Array.isArray(selectionData.rects) ? selectionData.rects : [];
  const selectedSpans = selectionData && Array.isArray(selectionData.spans) ? selectionData.spans : [];
  const selectedText = selectionData && typeof selectionData.text === 'string' ? selectionData.text : '';
  if (rectsIn.length === 0) {
    overlay.style.display = 'none';
    if (typeof window !== 'undefined') {
      window.__pdfCustomSelection = null;
    }
    return;
  }

  const layerRect = layer.getBoundingClientRect();
  const sx = (layer.offsetWidth > 0) ? (layerRect.width / layer.offsetWidth) : 1;
  const sy = (layer.offsetHeight > 0) ? (layerRect.height / layer.offsetHeight) : 1;
  const invSx = (Number.isFinite(sx) && sx > 0) ? (1 / sx) : 1;
  const invSy = (Number.isFinite(sy) && sy > 0) ? (1 / sy) : 1;
  const rects = [];
  for (const r of rectsIn) {
    if (r.width <= 0 || r.height <= 0) continue;
    const box = document.createElement('div');
    box.style.position = 'absolute';
    // Convert screen-space deltas to layer-local coordinates so highlights stay
    // aligned when the page container is zoom-scaled.
    box.style.left = `${(r.left - layerRect.left) * invSx}px`;
    box.style.top = `${(r.top - layerRect.top) * invSy}px`;
    box.style.width = `${r.width * invSx}px`;
    box.style.height = `${r.height * invSy}px`;
    box.style.background = 'rgba(59, 130, 246, 0.35)';
    box.style.pointerEvents = 'none';
    overlay.appendChild(box);
    rects.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
  }
  overlay.style.display = rects.length > 0 ? 'block' : 'none';

  if (typeof window !== 'undefined') {
    window.__pdfCustomSelection = {
      text: selectedText,
      rects,
      textLayer: layer
    };
  }

  if (layer.__customSelectionState) {
    layer.__customSelectionState.selectedSpans = selectedSpans.slice();
    layer.__customSelectionState.selectedRects = rects;
    layer.__customSelectionState.selectedText = selectedText;
  }
}

function installCustomSelectionEngine(layer) {
  if (!layer || layer.__customSelectionInstalled) return;
  layer.__customSelectionInstalled = true;
  layer.tabIndex = 0;

  const state = {
    dragging: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    selectedSpans: [],
    selectedRects: [],
    selectedText: '',
    dragRect: null
  };
  layer.__customSelectionState = state;
  state.charBoxCache = new WeakMap();
  state.jsTextBySpan = new WeakMap();
  state.measureCanvas = null;
  state.measureCtx = null;

  const getSelectableSpans = () => Array.from(layer.querySelectorAll('span'))
    .filter(s => {
      const t = (typeof s.__pdfSourceText === 'string' ? s.__pdfSourceText : (s.textContent || ''));
      if (!t) return false;
      // Keep space-only spans selectable so drag selection does not look
      // "ripped" between words. Still ignore pure line-break/control spans.
      return !/^[\r\n]+$/.test(t);
    });

  const intersects = (a, b) => !(a.right < b.left || a.left > b.right || a.bottom < b.top || a.top > b.bottom);
  const getSpanCharBoxes = (span) => {
    if (!span) return [];
    const text = (typeof span.__pdfSourceText === 'string') ? span.__pdfSourceText : (span.textContent || '');
    if (!text) return [];
    const cached = state.charBoxCache.get(span);
    if (cached && cached.text === text && Array.isArray(cached.boxes) && cached.boxes.length > 0) {
      return cached.boxes;
    }
    const node = span.firstChild;
    const boxes = [];
    if (node && node.nodeType === Node.TEXT_NODE) {
      const range = document.createRange();
      for (let i = 0; i < text.length; i++) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const rect = range.getBoundingClientRect();
        boxes.push({
          index: i,
          ch: text[i],
          rect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height
          }
        });
      }
      range.detach && range.detach();
    } else {
      // Fallback for strict no-DOM-text mode: approximate per-char boxes from
      // rendered span metrics using canvas text measurement.
      if (!state.measureCtx) {
        state.measureCanvas = document.createElement('canvas');
        state.measureCtx = state.measureCanvas.getContext('2d');
      }
      const cs = window.getComputedStyle(span);
      const fontStyle = cs.fontStyle || 'normal';
      const fontWeight = cs.fontWeight || '400';
      const fontSize = cs.fontSize || '12px';
      const fontFamily = cs.fontFamily || 'sans-serif';
      state.measureCtx.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
      const rect = span.getBoundingClientRect();
      const rawWidths = [];
      let rawTotal = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        let w = state.measureCtx.measureText(ch).width;
        if (!Number.isFinite(w) || w <= 0) {
          w = state.measureCtx.measureText(' ').width || 1;
        }
        rawWidths.push(w);
        rawTotal += w;
      }
      if (!Number.isFinite(rawTotal) || rawTotal <= 0) rawTotal = text.length;
      const scale = rect.width / rawTotal;
      let cursor = rect.left;
      for (let i = 0; i < text.length; i++) {
        const w = Math.max(0, rawWidths[i] * scale);
        boxes.push({
          index: i,
          ch: text[i],
          rect: {
            left: cursor,
            top: rect.top,
            right: cursor + w,
            bottom: rect.bottom,
            width: w,
            height: rect.height
          }
        });
        cursor += w;
      }
    }
    state.charBoxCache.set(span, { text, boxes });
    return boxes;
  };

  const buildSelectionFromDragRect = (dragRect) => {
    const spans = getSelectableSpans();
    const selectedRuns = [];
    const selectedRects = [];
    const selectedSpanSet = new Set();

    for (const span of spans) {
      const charBoxes = getSpanCharBoxes(span);
      if (!charBoxes.length) continue;
      const hits = charBoxes.filter(c => c.rect.width > 0 && c.rect.height > 0 && intersects(c.rect, dragRect));
      if (!hits.length) continue;
      selectedSpanSet.add(span);
      hits.sort((a, b) => a.index - b.index);
      let start = hits[0].index;
      let prev = hits[0].index;
      for (let i = 1; i <= hits.length; i++) {
        const cur = i < hits.length ? hits[i].index : null;
        const contiguous = cur != null && cur === prev + 1;
        if (contiguous) {
          prev = cur;
          continue;
        }
        const end = prev + 1;
        const sourceText = (typeof span.__pdfSourceText === 'string') ? span.__pdfSourceText : (span.textContent || '');
        const text = sourceText.slice(start, end);
        if (text) {
          const part = charBoxes.filter(c => c.index >= start && c.index < end);
          const union = {
            left: Math.min(...part.map(p => p.rect.left)),
            top: Math.min(...part.map(p => p.rect.top)),
            right: Math.max(...part.map(p => p.rect.right)),
            bottom: Math.max(...part.map(p => p.rect.bottom))
          };
          union.width = union.right - union.left;
          union.height = union.bottom - union.top;
          selectedRuns.push({ span, text, rect: union });
          selectedRects.push(union);
        }
        if (cur == null) break;
        start = cur;
        prev = cur;
      }
    }

    selectedRuns.sort((a, b) => {
      if (a.span === b.span) return a.rect.left - b.rect.left;
      const pos = a.span.compareDocumentPosition(b.span);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });

    return {
      spans: Array.from(selectedSpanSet),
      rects: selectedRects,
      text: composeTextFromCharRuns(selectedRuns)
    };
  };

  const updateFromRect = (x0, y0, x1, y1) => {
    const left = Math.min(x0, x1);
    const right = Math.max(x0, x1);
    const top = Math.min(y0, y1);
    const bottom = Math.max(y0, y1);
    const dragRect = { left, right, top, bottom };
    state.dragRect = dragRect;
    const selectionData = buildSelectionFromDragRect(dragRect);
    renderCustomSelection(layer, selectionData);
  };

  layer.__pdfSelectRect = (x0, y0, x1, y1) => {
    updateFromRect(x0, y0, x1, y1);
    return layer.__customSelectionState
      ? {
        rects: layer.__customSelectionState.selectedRects.length,
        text: layer.__customSelectionState.selectedText
      }
      : { rects: 0, text: '' };
  };

  const selectSingleAtPoint = (x, y) => {
    const pointRect = { left: x, right: x, top: y, bottom: y };
    const selectionData = buildSelectionFromDragRect(pointRect);
    if (selectionData && selectionData.rects && selectionData.rects.length > 0) {
      renderCustomSelection(layer, selectionData);
      return;
    }
    clearCustomSelectionOverlay(layer);
  };

  const inEditMode = () => (
    typeof window !== 'undefined' && !!(
      (window.textEditor && window.textEditor.isEditMode) ||
      (window.editorV2 && window.editorV2.editMode) ||
      window.__PDF_EDIT_MODE_ENABLED
    )
  );

  window.addEventListener('pointerdown', (e) => {
    if (inEditMode()) return;
    if (e.button !== 0) return;

    // Check if the click is on the text layer or its children
    const target = e.target;
    if (!layer.contains(target)) return;

    const lr = layer.getBoundingClientRect();
    if (e.clientX < lr.left || e.clientX > lr.right || e.clientY < lr.top || e.clientY > lr.bottom) return;

    e.preventDefault();
    layer.focus({ preventScroll: true });
    state.dragging = true;
    state.pointerId = e.pointerId;
    state.startX = e.clientX;
    state.startY = e.clientY;
    if (layer.setPointerCapture) {
      try { layer.setPointerCapture(e.pointerId); } catch (_) {}
    }
    clearCustomSelectionOverlay(layer);
  }, true);

  window.addEventListener('pointermove', (e) => {
    if (inEditMode()) return;
    if (!state.dragging || e.pointerId !== state.pointerId) return;
    e.preventDefault();
    updateFromRect(state.startX, state.startY, e.clientX, e.clientY);
  }, true);

  const finishDrag = (e) => {
    if (inEditMode()) return;
    if (!state.dragging) return;
    if (e && state.pointerId != null && e.pointerId !== state.pointerId) return;
    const endX = e ? e.clientX : state.startX;
    const endY = e ? e.clientY : state.startY;
    const moved = Math.hypot(endX - state.startX, endY - state.startY);
    if (moved < 3) {
      selectSingleAtPoint(endX, endY);
    } else {
      if (typeof layer.__pdfSelectRect === 'function') {
        layer.__pdfSelectRect(state.startX, state.startY, endX, endY);
      } else {
        updateFromRect(state.startX, state.startY, endX, endY);
      }
    }
    state.dragging = false;
    if (state.pointerId != null && layer.releasePointerCapture) {
      try { layer.releasePointerCapture(state.pointerId); } catch (_) {}
    }
    state.pointerId = null;
  };

  window.addEventListener('pointerup', finishDrag, true);
  window.addEventListener('pointercancel', finishDrag, true);

  // Mouse fallback for environments/layers where pointer events are intercepted.
  window.addEventListener('mousedown', (e) => {
    if (inEditMode()) return;
    if (e.button !== 0) return;

    // Check if the click is on the text layer or its children
    const target = e.target;
    if (!layer.contains(target)) return;

    const lr = layer.getBoundingClientRect();
    if (e.clientX < lr.left || e.clientX > lr.right || e.clientY < lr.top || e.clientY > lr.bottom) return;

    e.preventDefault();
    layer.focus({ preventScroll: true });
    state.dragging = true;
    state.pointerId = 'mouse';
    state.startX = e.clientX;
    state.startY = e.clientY;
    clearCustomSelectionOverlay(layer);
  }, true);

  window.addEventListener('mousemove', (e) => {
    if (inEditMode()) return;
    if (!state.dragging || state.pointerId !== 'mouse') return;
    e.preventDefault();
    updateFromRect(state.startX, state.startY, e.clientX, e.clientY);
  }, true);

  window.addEventListener('mouseup', (e) => {
    if (inEditMode()) return;
    if (!state.dragging || state.pointerId !== 'mouse') return;
    finishDrag({ pointerId: 'mouse', clientX: e.clientX, clientY: e.clientY });
  }, true);

  layer.addEventListener('keydown', async (e) => {
    const isEditMode = inEditMode();
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const key = (e.key || '').toLowerCase();
    if (key === 'a') {
      if (isEditMode) {
        // Preserve native Ctrl+A behavior in edit mode so browser drag/range
        // selection semantics stay intact while text is editable.
        return;
      }
      // Use custom selection for non-edit mode only.
      e.preventDefault();
      const spans = getSelectableSpans();
      const rects = spans
        .map(span => span.getBoundingClientRect())
        .filter(r => r.width > 0 && r.height > 0)
        .map(r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }));
      renderCustomSelection(layer, {
        spans,
        rects,
        text: spans.map(s => (typeof s.__pdfSourceText === 'string' ? s.__pdfSourceText : (s.textContent || ''))).join('\n')
      });
      return;
    }

    // Handle Escape key to clear selection in both edit and normal modes
    if (e.key === 'Escape' || key === 'escape') {
      e.preventDefault();
      clearCustomSelectionOverlay(layer);
      return;
    }

    if (key === 'c') {
      const text = layer.__customSelectionState && layer.__customSelectionState.selectedText
        ? layer.__customSelectionState.selectedText
        : '';
      if (!text) return;
      e.preventDefault();
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
        }
      } catch (_) {
        // Fallback to copy event path below.
        try { document.execCommand('copy'); } catch (_ignored) {}
      }
    }
  });

  layer.addEventListener('copy', (e) => {
    const text = layer.__customSelectionState && layer.__customSelectionState.selectedText
      ? layer.__customSelectionState.selectedText
      : '';
    if (!text) return;
    e.preventDefault();
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', text);
    }
  });
}

function buildModelSelectionData(runs, width, height, offsetX, offsetY) {
  const model = {
    pageWidth: width,
    pageHeight: height,
    chars: [],
    runs: []
  };
  if (!Array.isArray(runs) || runs.length === 0) {
    return model;
  }

  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const pendingRuns = [];
  for (const run of runs) {
    if (!run || typeof run.text !== 'string' || run.text.length === 0) continue;
    const text = run.text;
    const visEnd = run.endVisible != null && run.endVisible > run.start ? run.endVisible : run.end;
    const startPt = transformPoint(run.start || 0, 0, run.matrix);
    const endPt = transformPoint(visEnd || run.start || 0, 0, run.matrix);
    const startCss = { x: startPt[0] - offsetX, y: height + offsetY - startPt[1] };
    const endCss = { x: endPt[0] - offsetX, y: height + offsetY - endPt[1] };
    const dx = endCss.x - startCss.x;
    const dy = endCss.y - startCss.y;
    const advance = Math.hypot(dx, dy);
    if (!(advance > 0.01)) continue;

    const ux = dx / advance;
    const uy = dy / advance;
    const nx = -uy;
    const ny = ux;
    const rawFontSize = Math.max(1, Number(run.fontSize) || 12);
    // The matrix transforms text-space to page-space. The perpendicular (height)
    // direction in text-space is the y-axis (0,1), which maps to (m[2], m[3]) in
    // page-space. Scale fontSize by this factor so selection height matches the
    // visually rendered text size (advance width is already correct because
    // start/end positions go through transformPoint with the full matrix).
    const m = run.matrix;
    const vertScale = Math.hypot(m[2] || 0, m[3] || 0);
    const fontSize = Math.max(1, rawFontSize * (vertScale > 0.001 ? vertScale : 1));
    const ascentRatio = Number(run.ascentRatio);
    const descentRatio = Number(run.descentRatio);
    const hasAscentRatio = Number.isFinite(ascentRatio) && ascentRatio > 0;
    const hasDescentRatio = Number.isFinite(descentRatio) && descentRatio > 0;
    let ascent = fontSize * (hasAscentRatio ? ascentRatio : 0.8);
    let descent = hasDescentRatio ? (fontSize * descentRatio) : (fontSize - ascent);
    if (!(descent > 0)) descent = Math.max(1, fontSize * 0.2);

    if (measureCtx) {
      const fontSizePx = `${fontSize}px`;
      const fallbackFamily = 'sans-serif';
      measureCtx.font = `${fontSizePx} ${fallbackFamily}`;
    }
    const raw = [];
    let rawTotal = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      let w = measureCtx ? measureCtx.measureText(ch).width : 0;
      if (!Number.isFinite(w) || w <= 0) w = 1;
      raw.push(w);
      rawTotal += w;
    }
    if (!(rawTotal > 0)) rawTotal = text.length || 1;
    const widthScale = advance / rawTotal;
    pendingRuns.push({
      text,
      sourceRunId: Number.isFinite(run.sourceRunId) ? Number(run.sourceRunId) : null,
      startCss,
      endCss,
      fontSize,
      ux,
      uy,
      nx,
      ny,
      ascent,
      descent,
      raw,
      widthScale,
      font: run.font || null,
      fontDisplayName: run.fontDisplayName || null,
      charIds: Array.isArray(run.charIds) ? run.charIds.slice() : (run.charId ? [run.charId] : []),
      operatorGroups: Array.isArray(run.operatorGroups) ? run.operatorGroups.slice() : [],
      glyphPlacements: Array.isArray(run.glyphPlacements) ? run.glyphPlacements.map((glyph) => ({
        charId: glyph && glyph.charId ? String(glyph.charId) : '',
        matrix: Array.isArray(glyph && glyph.matrix) ? glyph.matrix.slice(0, 6) : null,
        color: glyph && glyph.color ? glyph.color : (run.color || null)
      })).filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) : [],
      ascentRatio: hasAscentRatio ? ascentRatio : 0.8,
      descentRatio: hasDescentRatio ? descentRatio : (descent / Math.max(1, fontSize)),
      color: run.color || null,
      charSpacing: run.charSpacing || 0,
      wordSpacing: run.wordSpacing || 0
    });
  }

  if (!pendingRuns.length) {
    return model;
  }

  const fontSizes = pendingRuns
    .map(r => r.fontSize)
    .filter(v => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const medianFont = fontSizes.length
    ? (fontSizes[Math.floor((fontSizes.length - 1) / 2)] + fontSizes[Math.floor(fontSizes.length / 2)]) * 0.5
    : 12;
  const lineTol = Math.max(3, Math.min(20, medianFont * 0.55));

  const detectColumnBounds = (runsIn) => {
    if (!Array.isArray(runsIn) || runsIn.length < 16) return [];
    const byY = runsIn.slice().sort((a, b) => {
      const dy = a.startCss.y - b.startCss.y;
      if (Math.abs(dy) > lineTol) return dy;
      return a.startCss.x - b.startCss.x;
    });
    const lineAnchors = [];
    let line = [];
    let lineY = null;
    const flushLine = () => {
      if (!line.length) return;
      lineAnchors.push(Math.min(...line.map(r => r.startCss.x)));
      line = [];
      lineY = null;
    };
    for (const r of byY) {
      const y = r.startCss.y;
      if (lineY == null || Math.abs(y - lineY) <= lineTol) {
        line.push(r);
        lineY = lineY == null ? y : ((lineY * (line.length - 1) + y) / line.length);
      } else {
        flushLine();
        line.push(r);
        lineY = y;
      }
    }
    flushLine();
    if (lineAnchors.length < 8) return [];
    const starts = lineAnchors.slice().sort((a, b) => a - b);
    const threshold = Math.max(48, width * 0.12);
    const minBucket = Math.max(3, Math.floor(starts.length * 0.2));
    const bounds = [];
    let bucketStart = 0;
    for (let i = 1; i < starts.length; i++) {
      const gap = starts[i] - starts[i - 1];
      const leftSize = i - bucketStart;
      const rightSize = starts.length - i;
      if (gap > threshold && leftSize >= minBucket && rightSize >= minBucket) {
        bounds.push((starts[i - 1] + starts[i]) * 0.5);
        bucketStart = i;
      }
    }
    return bounds;
  };

  const columnBounds = detectColumnBounds(pendingRuns);
  const columnIndexOf = (x) => {
    let idx = 0;
    for (const b of columnBounds) {
      if (x > b) idx++;
    }
    return idx;
  };

  pendingRuns.sort((a, b) => {
    if (columnBounds.length) {
      const ac = columnIndexOf(a.startCss.x);
      const bc = columnIndexOf(b.startCss.x);
      if (ac !== bc) return ac - bc;
    }
    const dy = a.startCss.y - b.startCss.y;
    if (Math.abs(dy) > lineTol) return dy;
    return a.startCss.x - b.startCss.x;
  });

  let globalOrder = 0;
  for (let runId = 0; runId < pendingRuns.length; runId++) {
    const r = pendingRuns[runId];
    const sourceRunId = Number.isFinite(r.sourceRunId) ? Number(r.sourceRunId) : runId;
    // Compute bounding rect for gap detection in composeTextFromCharRuns
    const rp1x = r.startCss.x - r.nx * r.ascent;
    const rp1y = r.startCss.y - r.ny * r.ascent;
    const rp2x = r.endCss.x - r.nx * r.ascent;
    const rp2y = r.endCss.y - r.ny * r.ascent;
    const rp3x = r.endCss.x + r.nx * r.descent;
    const rp3y = r.endCss.y + r.ny * r.descent;
    const rp4x = r.startCss.x + r.nx * r.descent;
    const rp4y = r.startCss.y + r.ny * r.descent;
    const rleft = Math.min(rp1x, rp2x, rp3x, rp4x);
    const rright = Math.max(rp1x, rp2x, rp3x, rp4x);
    const rtop = Math.min(rp1y, rp2y, rp3y, rp4y);
    const rbottom = Math.max(rp1y, rp2y, rp3y, rp4y);
    model.runs.push({
      id: runId,
      sourceRunId,
      text: r.text,
      y: r.startCss.y,
      x: r.startCss.x,
      ux: r.ux,
      uy: r.uy,
      column: columnIndexOf(r.startCss.x),
      font: r.font,
      fontDisplayName: r.fontDisplayName || null,
      charIds: Array.isArray(r.charIds) ? r.charIds.slice() : [],
      operatorGroups: Array.isArray(r.operatorGroups) ? r.operatorGroups.slice() : [],
      glyphPlacements: Array.isArray(r.glyphPlacements) ? r.glyphPlacements.map((glyph) => ({
        charId: glyph.charId,
        matrix: Array.isArray(glyph.matrix) ? glyph.matrix.slice(0, 6) : null,
        color: glyph.color || r.color || null
      })).filter((glyph) => glyph.charId && Array.isArray(glyph.matrix) && glyph.matrix.length >= 6) : [],
      fontSize: r.fontSize,
      ascentRatio: r.ascentRatio,
      descentRatio: r.descentRatio,
      color: r.color,
      charSpacing: r.charSpacing,
      wordSpacing: r.wordSpacing,
      rect: { left: rleft, top: rtop, right: rright, bottom: rbottom, width: rright - rleft, height: rbottom - rtop }
    });
    let cursor = 0;
    for (let i = 0; i < r.text.length; i++) {
      const w = Math.max(0.0001, r.raw[i] * r.widthScale);
      const a0 = cursor;
      const a1 = cursor + w;
      cursor += w;
      const sx0 = r.startCss.x + r.ux * a0;
      const sy0 = r.startCss.y + r.uy * a0;
      const sx1 = r.startCss.x + r.ux * a1;
      const sy1 = r.startCss.y + r.uy * a1;

      const p1 = { x: sx0 - r.nx * r.ascent, y: sy0 - r.ny * r.ascent };
      const p2 = { x: sx1 - r.nx * r.ascent, y: sy1 - r.ny * r.ascent };
      const p3 = { x: sx1 + r.nx * r.descent, y: sy1 + r.ny * r.descent };
      const p4 = { x: sx0 + r.nx * r.descent, y: sy0 + r.ny * r.descent };

      let left = Math.min(p1.x, p2.x, p3.x, p4.x);
      let right = Math.max(p1.x, p2.x, p3.x, p4.x);
      let top = Math.min(p1.y, p2.y, p3.y, p4.y);
      let bottom = Math.max(p1.y, p2.y, p3.y, p4.y);
      const minW = Math.max(0.5, Math.min(8, r.fontSize * 0.08));
      const minH = Math.max(1.5, Math.min(24, r.fontSize * 0.9));
      if ((right - left) < minW) {
        const cx = (left + right) * 0.5;
        left = cx - minW * 0.5;
        right = cx + minW * 0.5;
      }
      if ((bottom - top) < minH) {
        const cy = (top + bottom) * 0.5;
        top = cy - minH * 0.5;
        bottom = cy + minH * 0.5;
      }
      model.chars.push({
        runId,
        sourceRunId,
        index: i,
        order: globalOrder++,
        ch: r.text[i],
        rect: {
          left,
          top,
          right,
          bottom,
          width: right - left,
          height: bottom - top
        }
      });
    }
  }
  model.chars.sort((a, b) => a.order - b.order);
  model.charByOrder = model.chars.slice();
  return model;
}

function applyEditorSelectionPatches(container, model) {
  if (!container || !model || !Array.isArray(model.runs) || !Array.isArray(model.chars)) return model;
  const patchMap = container.__editorV2SelectionPatches;
  if (!(patchMap instanceof Map) || patchMap.size === 0) return model;

  const applySinglePatch = (patch) => {
    if (!patch || typeof patch !== 'object') return;
    const targetRunIds = new Set(
      Array.from(patch.targetRunIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id))
    );
    const targetSourceRunIds = new Set(
      Array.from(patch.targetSourceRunIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id))
    );
    if (!targetRunIds.size && !targetSourceRunIds.size) return;

    const matchesTarget = (item) => {
      if (!item) return false;
      const runId = Number(item.runId != null ? item.runId : item.id);
      const sourceRunId = Number(item.sourceRunId);
      if (targetRunIds.has(runId)) return true;
      if (targetSourceRunIds.size && targetSourceRunIds.has(sourceRunId)) {
        if (!targetRunIds.size || targetRunIds.has(runId)) return true;
      }
      return false;
    };

    const orderedChars = model.chars
      .slice()
      .sort((a, b) => (Number(a && a.order) || 0) - (Number(b && b.order) || 0));
    const firstTargetIndex = orderedChars.findIndex((ch) => matchesTarget(ch));
    if (firstTargetIndex < 0 && !model.runs.some((run) => matchesTarget(run))) return;

    let primaryRun = null;
    for (const run of model.runs) {
      if (!matchesTarget(run)) continue;
      const runId = Number(run.id);
      const sourceRunId = Number(run.sourceRunId);
      const isPrimary = runId === Number(patch.primaryRunId)
        || (Number.isFinite(Number(patch.primarySourceRunId)) && sourceRunId === Number(patch.primarySourceRunId));
      if (isPrimary && !primaryRun) {
        primaryRun = run;
      }
    }
    if (!primaryRun) {
      primaryRun = model.runs.find((run) => matchesTarget(run)) || null;
    }
    if (!primaryRun) return;

    const remainingChars = orderedChars.filter((ch) => !matchesTarget(ch));
    const insertedChars = Array.isArray(patch.chars)
      ? patch.chars.map((ch) => ({
          ...ch,
          runId: Number(primaryRun.id),
          sourceRunId: Number.isFinite(Number(primaryRun.sourceRunId))
            ? Number(primaryRun.sourceRunId)
            : (Number.isFinite(Number(patch.primarySourceRunId))
              ? Number(patch.primarySourceRunId)
              : Number(primaryRun.id)),
          index: Number.isFinite(Number(ch && ch.index)) ? Number(ch.index) : 0,
          ch: typeof (ch && ch.ch) === 'string' ? ch.ch : '',
          rect: ch && ch.rect ? { ...ch.rect } : null
        }))
      : [];
    const insertAt = firstTargetIndex >= 0 ? firstTargetIndex : remainingChars.length;
    remainingChars.splice(insertAt, 0, ...insertedChars);
    model.chars = remainingChars.map((ch, idx) => ({
      ...ch,
      order: idx
    }));
    model.charByOrder = model.chars.slice();

    for (const run of model.runs) {
      if (!matchesTarget(run)) continue;
      const runId = Number(run.id);
      const sourceRunId = Number(run.sourceRunId);
      const isPrimary = runId === Number(primaryRun.id)
        || (Number.isFinite(Number(primaryRun.sourceRunId)) && sourceRunId === Number(primaryRun.sourceRunId));
      if (isPrimary) {
        run.text = String(patch.text || '');
        run.__editorHidden = false;
      } else {
        run.text = '';
        run.__editorHidden = true;
      }
    }

    if (insertedChars.length && insertedChars[0] && insertedChars[0].rect) {
      primaryRun.x = Number(insertedChars[0].rect.left) || primaryRun.x;
      primaryRun.y = Number(insertedChars[0].rect.bottom) || primaryRun.y;
    }
  };

  for (const patch of patchMap.values()) {
    applySinglePatch(patch);
  }
  return model;
}

function installModelSelectionEngine(container) {
  if (!container || container.__modelSelectionInstalled) return;
  container.__modelSelectionInstalled = true;
  container.tabIndex = 0;

  const state = {
    dragging: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    hasDragged: false,
    anchorOrder: null,
    focusOrder: null
  };
  container.__modelSelectionState = state;

  // Helper: Get or create CoordinateTransform for this container
  const getCoordTransform = () => {
    if (container.__pdfCoordTransform) {
      // Update zoom on each access
      container.__pdfCoordTransform.detectZoom();
      return container.__pdfCoordTransform;
    }

    // Create new CoordinateTransform if available
    if (typeof window !== 'undefined' && window.CoordinateTransform) {
      const base = getBaseSize();
      const pageBox = container.__pdfPageBox || null;
      const offsetX = pageBox ? (pageBox[0] || 0) : 0;
      const offsetY = pageBox ? (pageBox[1] || 0) : 0;

      container.__pdfCoordTransform = new window.CoordinateTransform(
        base.width || 800,
        base.height || 600,
        1.0,
        offsetX,
        offsetY,
        container
      );
      return container.__pdfCoordTransform;
    }

    return null;
  };

  // Listen to browser selection changes in edit mode to sync highlight boxes
  if (typeof document !== 'undefined') {
    const syncEditModeSelection = () => {
      const isEditMode = container.__pdfTextSelectionEditMode;
      if (!isEditMode) return;

      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        clearSelection();
        return;
      }

      // Extract text from selection
      const text = sel.toString();

      // Get bounding rectangles from actual browser selection
      const rectsLocal = [];
      const coordTransform = getCoordTransform();

      for (let i = 0; i < sel.rangeCount; i++) {
        const range = sel.getRangeAt(i);
        const clientRects = range.getClientRects();
        for (let j = 0; j < clientRects.length; j++) {
          const rect = clientRects[j];

          let localRect;
          if (coordTransform) {
            // Use CoordinateTransform for consistent coordinate conversion
            localRect = coordTransform.screenRectToLocal(rect);
          } else {
            // Fallback to manual conversion
            const containerRect = container.getBoundingClientRect();
            const base = getBaseSize();
            const zoomX = base.width > 0 ? (containerRect.width / base.width) : 1;
            const zoomY = base.height > 0 ? (containerRect.height / base.height) : 1;
            const invZoomX = zoomX > 0 ? (1 / zoomX) : 1;
            const invZoomY = zoomY > 0 ? (1 / zoomY) : 1;

            const left = (rect.left - containerRect.left) * invZoomX;
            const top = (rect.top - containerRect.top) * invZoomY;
            const right = (rect.right - containerRect.left) * invZoomX;
            const bottom = (rect.bottom - containerRect.top) * invZoomY;

            localRect = {
              left,
              top,
              right,
              bottom,
              width: right - left,
              height: bottom - top
            };
          }

          if (localRect.width > 0.5 && localRect.height > 0.5) {
            rectsLocal.push(localRect);
          }
        }
      }

      if (rectsLocal.length > 0) {
        renderSelection(text, rectsLocal);
      }
    };

    // Debounce selection changes to avoid excessive updates
    let selectionTimeout = null;
    const onSelectionChange = () => {
      if (selectionTimeout) clearTimeout(selectionTimeout);
      selectionTimeout = setTimeout(syncEditModeSelection, 10);
    };

    document.addEventListener('selectionchange', onSelectionChange);
    container.__editModeSelectionListener = () => {
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }

  const ensureOverlay = () => {
    let overlay = container.querySelector('.custom-selection-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.className = 'custom-selection-overlay';
      overlay.style.position = 'absolute';
      overlay.style.left = '0';
      overlay.style.top = '0';
      overlay.style.width = '100%';
      overlay.style.height = '100%';
      overlay.style.pointerEvents = 'none';
      overlay.style.zIndex = '6';
      overlay.style.display = 'none';
      container.appendChild(overlay);
    }
    const model = container.__pdfTextSelectionModel || {};
    const baseW = (Number.isFinite(model.pageWidth) && model.pageWidth > 0)
      ? model.pageWidth
      : (parseFloat(container.dataset.pageWidth) || container.offsetWidth || 0);
    const baseH = (Number.isFinite(model.pageHeight) && model.pageHeight > 0)
      ? model.pageHeight
      : (parseFloat(container.dataset.pageHeight) || container.offsetHeight || 0);
    if (baseW > 0) overlay.style.width = `${baseW}px`;
    if (baseH > 0) overlay.style.height = `${baseH}px`;

    // Ensure overlay is in logical coordinates (no additional transform needed,
    // as it inherits container's zoom transform as a child element)
    overlay.style.transformOrigin = '0 0';

    return overlay;
  };

  const getBaseSize = () => {
    const model = container.__pdfTextSelectionModel || {};
    const width = (Number.isFinite(model.pageWidth) && model.pageWidth > 0)
      ? model.pageWidth
      : (parseFloat(container.dataset.pageWidth) || container.offsetWidth || 1);
    const height = (Number.isFinite(model.pageHeight) && model.pageHeight > 0)
      ? model.pageHeight
      : (parseFloat(container.dataset.pageHeight) || container.offsetHeight || 1);
    return { width, height };
  };

  const clearSelection = () => {
    const overlay = ensureOverlay();
    overlay.innerHTML = '';
    overlay.style.display = 'none';
    if (typeof window !== 'undefined') window.__pdfCustomSelection = null;
    state.anchorOrder = null;
    state.focusOrder = null;
  };

  const hideContextMenu = () => {
    const menu = document.querySelector('.pdf-selection-context-menu');
    if (menu && menu.parentNode) menu.parentNode.removeChild(menu);
  };

  const copyTextToClipboard = async (text) => {
    const value = typeof text === 'string' ? text : '';
    if (!value) return false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (_) {
      return false;
    }
  };

  const showContextMenu = (x, y) => {
    hideContextMenu();
    const menu = document.createElement('div');
    menu.className = 'pdf-selection-context-menu';
    menu.style.position = 'fixed';
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    menu.style.background = '#1f2937';
    menu.style.color = '#fff';
    menu.style.border = '1px solid rgba(255,255,255,0.18)';
    menu.style.borderRadius = '6px';
    menu.style.padding = '6px 0';
    menu.style.zIndex = '99999';
    menu.style.minWidth = '120px';
    menu.style.boxShadow = '0 10px 24px rgba(0,0,0,0.25)';

    const copyItem = document.createElement('button');
    copyItem.type = 'button';
    copyItem.textContent = 'Copy';
    copyItem.style.display = 'block';
    copyItem.style.width = '100%';
    copyItem.style.border = '0';
    copyItem.style.background = 'transparent';
    copyItem.style.color = '#fff';
    copyItem.style.textAlign = 'left';
    copyItem.style.padding = '8px 12px';
    copyItem.style.cursor = 'pointer';
    copyItem.addEventListener('mouseenter', () => { copyItem.style.background = 'rgba(255,255,255,0.12)'; });
    copyItem.addEventListener('mouseleave', () => { copyItem.style.background = 'transparent'; });
    copyItem.addEventListener('click', async () => {
      const text = (typeof window !== 'undefined' && window.__pdfCustomSelection && window.__pdfCustomSelection.text) || '';
      if (text) {
        await copyTextToClipboard(text);
      }
      hideContextMenu();
    });
    menu.appendChild(copyItem);
    document.body.appendChild(menu);
  };

  const toLocal = (clientX, clientY) => {
    const coordTransform = getCoordTransform();

    if (coordTransform) {
      // Use CoordinateTransform for consistent coordinate conversion
      return coordTransform.screenToLocal(clientX, clientY);
    }

    // Fallback to manual conversion
    const cr = container.getBoundingClientRect();
    const base = getBaseSize();
    const sx = base.width > 0 ? (cr.width / base.width) : 1;
    const sy = base.height > 0 ? (cr.height / base.height) : 1;
    const invSx = (Number.isFinite(sx) && sx > 0) ? (1 / sx) : 1;
    const invSy = (Number.isFinite(sy) && sy > 0) ? (1 / sy) : 1;
    return {
      x: (clientX - cr.left) * invSx,
      y: (clientY - cr.top) * invSy
    };
  };

  const normalizeLocalRect = (r) => {
    if (!r) return null;
    let left = Number(r.left);
    let top = Number(r.top);
    let right = Number(r.right);
    let bottom = Number(r.bottom);
    if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(right) || !Number.isFinite(bottom)) {
      return null;
    }
    if (right < left) { const t = left; left = right; right = t; }
    if (bottom < top) { const t = top; top = bottom; bottom = t; }
    const minW = 0.6;
    const minH = 1.5;
    if ((right - left) < minW) {
      const cx = (left + right) * 0.5;
      left = cx - minW * 0.5;
      right = cx + minW * 0.5;
    }
    if ((bottom - top) < minH) {
      const cy = (top + bottom) * 0.5;
      top = cy - minH * 0.5;
      bottom = cy + minH * 0.5;
    }
    return {
      left,
      top,
      right,
      bottom,
      width: right - left,
      height: bottom - top
    };
  };

  const renderSelection = (text, rectsLocal) => {
    const overlay = ensureOverlay();
    overlay.innerHTML = '';
    const localRects = (Array.isArray(rectsLocal) ? rectsLocal : [])
      .map(normalizeLocalRect)
      .filter(r => !!r);
    if (localRects.length === 0) {
      overlay.style.display = 'none';
      if (typeof window !== 'undefined') window.__pdfCustomSelection = null;
      return;
    }
    for (const r of localRects) {
      const box = document.createElement('div');
      box.style.position = 'absolute';
      // Round to pixel boundaries for crisp rendering
      box.style.left = `${Math.round(r.left * 100) / 100}px`;
      box.style.top = `${Math.round(r.top * 100) / 100}px`;
      box.style.width = `${Math.round(r.width * 100) / 100}px`;
      box.style.height = `${Math.round(r.height * 100) / 100}px`;
      box.style.background = 'rgba(59, 130, 246, 0.35)';
      box.style.pointerEvents = 'none';
      overlay.appendChild(box);
    }
    overlay.style.display = 'block';

    const coordTransform = getCoordTransform();
    const rects = localRects.map(r => {
      let screenRect;

      if (coordTransform) {
        // Use CoordinateTransform for consistent coordinate conversion
        screenRect = coordTransform.localRectToScreen(r);
      } else {
        // Fallback to manual conversion
        const cr = container.getBoundingClientRect();
        const base = getBaseSize();
        const sx = base.width > 0 ? (cr.width / base.width) : 1;
        const sy = base.height > 0 ? (cr.height / base.height) : 1;

        screenRect = {
          left: cr.left + r.left * sx,
          top: cr.top + r.top * sy,
          right: cr.left + r.right * sx,
          bottom: cr.top + r.bottom * sy
        };
        screenRect.width = screenRect.right - screenRect.left;
        screenRect.height = screenRect.bottom - screenRect.top;
      }

      // Apply minimum size for screen coordinates
      let { left, top, right, bottom } = screenRect;
      const minScreenW = 1.0;
      const minScreenH = 1.5;
      if ((right - left) < minScreenW) {
        const cx = (left + right) * 0.5;
        left = cx - minScreenW * 0.5;
        right = cx + minScreenW * 0.5;
      }
      if ((bottom - top) < minScreenH) {
        const cy = (top + bottom) * 0.5;
        top = cy - minScreenH * 0.5;
        bottom = cy + minScreenH * 0.5;
      }

      return {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top
      };
    });

    if (typeof window !== 'undefined') {
      const model = container.__pdfTextSelectionModel || {};
      window.__pdfCustomSelection = {
        text: text || '',
        rects,
        rectsLocal: localRects,
        container,
        pageWidth: model.pageWidth || container.offsetWidth || 612,
        pageHeight: model.pageHeight || container.offsetHeight || 792
      };
    }
  };

  const pointRectDistanceSq = (x, y, r) => {
    const dx = x < r.left ? (r.left - x) : (x > r.right ? (x - r.right) : 0);
    const dy = y < r.top ? (r.top - y) : (y > r.bottom ? (y - r.bottom) : 0);
    return dx * dx + dy * dy;
  };

  const isSelectableChar = (c) => {
    if (!c || !c.rect || c.rect.width <= 0 || c.rect.height <= 0) return false;
    const ch = typeof c.ch === 'string' ? c.ch : '';
    // Include spaces/tabs in selection; exclude only explicit line breaks/control chars.
    return ch !== '\n' && ch !== '\r' && ch !== '\u0000';
  };

  const getSelectableChars = () => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !Array.isArray(model.chars) || model.chars.length === 0) return [];
    return model.chars.filter(isSelectableChar);
  };

  const findNearestChar = (x, y) => {
    const chars = getSelectableChars();
    if (!chars.length) return null;
    let best = null;
    let bestDist = Infinity;
    for (const c of chars) {
      const d = pointRectDistanceSq(x, y, c.rect);
      if (d < bestDist) {
        bestDist = d;
        best = c;
      }
    }
    return best;
  };

  const isOverText = (x, y) => {
    const chars = getSelectableChars();
    if (!chars.length) return false;
    const threshold = 2; // pixels - very small threshold to detect actual text hover
    for (const c of chars) {
      const d = pointRectDistanceSq(x, y, c.rect);
      if (d <= threshold * threshold) return true;
    }
    return false;
  };

  const emitFontInfo = (charObj) => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !charObj) {
      window.dispatchEvent(new CustomEvent('pdffontinfo', { detail: null }));
      return;
    }
    const run = Array.isArray(model.runs) ? model.runs.find(r => r.id === charObj.runId) : null;
    if (!run) {
      window.dispatchEvent(new CustomEvent('pdffontinfo', { detail: null }));
      return;
    }
    window.dispatchEvent(new CustomEvent('pdffontinfo', { detail: {
      font: run.font || '(unknown)',
      fontSize: run.fontSize || 0,
      color: run.color || '#000000',
      charSpacing: run.charSpacing || 0,
      wordSpacing: run.wordSpacing || 0
    }}));
  };

  const buildSelectionFromOrders = (orderA, orderB) => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !Array.isArray(model.chars) || model.chars.length === 0) {
      renderSelection('', []);
      return;
    }
    if (!Number.isFinite(orderA) || !Number.isFinite(orderB)) {
      renderSelection('', []);
      return;
    }
    state.anchorOrder = orderA;
    state.focusOrder = orderB;
    const lo = Math.min(orderA, orderB);
    const hi = Math.max(orderA, orderB);
    const rangeChars = model.chars
      .filter(c => Number.isFinite(c.order) && c.order >= lo && c.order <= hi)
      .sort((a, b) => a.order - b.order);
    if (!rangeChars.length) {
      renderSelection('', []);
      return;
    }
    const hasSelectable = rangeChars.some(isSelectableChar);
    if (!hasSelectable) {
      renderSelection('', []);
      return;
    }
    const selectedText = composeTextFromSelectedChars(rangeChars);
    let rectsLocal = [];
    let group = [];
    const lineTol = (() => {
      const hs = rangeChars.map(c => Number(c && c.rect && c.rect.height)).filter(v => Number.isFinite(v) && v > 0);
      if (!hs.length) return 3;
      const s = hs.slice().sort((a, b) => a - b);
      const m = Math.floor(s.length / 2);
      const med = s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
      return Math.max(2, Math.min(18, med * 0.55));
    })();
    const sameVisualLine = (a, b) => {
      if (!a || !b || !a.rect || !b.rect) return false;
      const acy = a.rect.top + a.rect.height * 0.5;
      const bcy = b.rect.top + b.rect.height * 0.5;
      return Math.abs(acy - bcy) <= lineTol;
    };
    const flushGroup = () => {
      if (!group.length) return;
      const union = {
        left: Math.min(...group.map(p => p.rect.left)),
        top: Math.min(...group.map(p => p.rect.top)),
        right: Math.max(...group.map(p => p.rect.right)),
        bottom: Math.max(...group.map(p => p.rect.bottom))
      };
      union.width = union.right - union.left;
      union.height = union.bottom - union.top;
      rectsLocal.push(union);
      group = [];
    };

    for (const cur of rangeChars) {
      if (!isSelectableChar(cur)) {
        flushGroup();
        continue;
      }
      if (!group.length) {
        group = [cur];
        continue;
      }
      const prev = group[group.length - 1];
      const contiguous = Number.isFinite(prev.order) && Number.isFinite(cur.order) && cur.order === (prev.order + 1);
      const sameLine = sameVisualLine(prev, cur);
      if (contiguous && sameLine) {
        group.push(cur);
        continue;
      }
      flushGroup();
      group = [cur];
    }
    flushGroup();

    // If in edit mode with synthetic text layer, use actual browser selection rectangles
    // for pixel-perfect alignment instead of calculated model rectangles
    const isEditMode = container.__pdfTextSelectionEditMode;
    if (isEditMode && typeof window !== 'undefined' && window.getSelection) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const extractedRects = [];
        for (let i = 0; i < sel.rangeCount; i++) {
          const range = sel.getRangeAt(i);
          const clientRects = range.getClientRects();
          for (let j = 0; j < clientRects.length; j++) {
            const rect = clientRects[j];
            // Convert screen coordinates to logical container coordinates
            const containerRect = container.getBoundingClientRect();
            const base = getBaseSize();
            const zoomX = base.width > 0 ? (containerRect.width / base.width) : 1;
            const zoomY = base.height > 0 ? (containerRect.height / base.height) : 1;
            const invZoomX = zoomX > 0 ? (1 / zoomX) : 1;
            const invZoomY = zoomY > 0 ? (1 / zoomY) : 1;

            const left = (rect.left - containerRect.left) * invZoomX;
            const top = (rect.top - containerRect.top) * invZoomY;
            const right = (rect.right - containerRect.left) * invZoomX;
            const bottom = (rect.bottom - containerRect.top) * invZoomY;

            extractedRects.push({
              left,
              top,
              right,
              bottom,
              width: right - left,
              height: bottom - top
            });
          }
        }
        if (extractedRects.length > 0) {
          rectsLocal = extractedRects;
        }
      }
    }

    renderSelection(selectedText, rectsLocal);
    const firstSelectable = rangeChars.find(isSelectableChar) || null;
    if (firstSelectable) emitFontInfo(firstSelectable);
  };

  const buildWordSelectionFromChar = (anchorChar) => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !anchorChar) {
      renderSelection('', []);
      return;
    }
    const run = Array.isArray(model.runs) ? model.runs.find(r => r.id === anchorChar.runId) : null;
    if (!run || typeof run.text !== 'string' || run.text.length === 0) {
      renderSelection('', []);
      return;
    }
    const text = run.text;
    let start = Math.max(0, Math.min(text.length - 1, anchorChar.index));
    let end = start + 1;
    const isWordChar = (ch) => /[0-9A-Za-z_\u00C0-\u024F\u0400-\u04FF]/.test(ch);
    if (!isWordChar(text[start])) {
      while (start > 0 && !isWordChar(text[start])) start--;
      if (!isWordChar(text[start])) {
        while (end < text.length && !isWordChar(text[end])) end++;
        if (end < text.length) start = end;
      }
    }
    while (start > 0 && isWordChar(text[start - 1])) start--;
    while (end < text.length && isWordChar(text[end])) end++;
    const runChars = model.chars.filter(c => c.runId === anchorChar.runId);
    const first = runChars.find(c => c.index === start);
    const last = [...runChars].reverse().find(c => c.index === (end - 1));
    if (!first || !last) {
      renderSelection('', []);
      return;
    }
    buildSelectionFromOrders(first.order, last.order);
  };

  const buildSentenceSelectionFromChar = (anchorChar) => {
    const model = container.__pdfTextSelectionModel;
    if (!model || !anchorChar || !Array.isArray(model.charByOrder) || !model.charByOrder.length) {
      renderSelection('', []);
      return;
    }
    const chars = model.charByOrder;
    let idx = chars.findIndex(c => c.order === anchorChar.order);
    if (idx < 0) idx = 0;
    const stopPunct = /[.!?]/;
    let left = idx;
    while (left > 0) {
      const prev = chars[left - 1];
      if (!prev || !prev.ch) break;
      if (stopPunct.test(prev.ch)) break;
      left--;
    }
    let right = idx;
    while (right < chars.length - 1) {
      const cur = chars[right];
      if (cur && cur.ch && stopPunct.test(cur.ch) && right > idx) break;
      right++;
      const now = chars[right];
      if (now && now.ch && stopPunct.test(now.ch)) break;
    }
    const first = chars[left];
    const last = chars[right] || chars[chars.length - 1];
    if (!first || !last) {
      renderSelection('', []);
      return;
    }
    buildSelectionFromOrders(first.order, last.order);
  };

  const onDown = (e) => {
    const targetEl = e && e.target;
    if (targetEl && typeof targetEl.closest === 'function') {
      if (targetEl.closest('input, textarea, select, button, option, label, [contenteditable="true"], .form-field-overlay, .pdf-form-field-wrapper, .pdf-form-widget, .pdf-link-overlay')) {
        return;
      }
    }
    const isEditMode = typeof window !== 'undefined' && !!(
      (window.textEditor && window.textEditor.isEditMode) ||
      (window.editorV2 && window.editorV2.editMode) ||
      window.__PDF_EDIT_MODE_ENABLED
    );
    if (isEditMode || e.button !== 0) return;
    const cr = container.getBoundingClientRect();
    if (e.clientX < cr.left || e.clientX > cr.right || e.clientY < cr.top || e.clientY > cr.bottom) return;
    e.preventDefault();
    container.focus({ preventScroll: true });
    state.dragging = true;
    state.pointerId = e.pointerId;
    const p = toLocal(e.clientX, e.clientY);
    state.startX = p.x;
    state.startY = p.y;
    state.hasDragged = false;
    clearSelection();
    const nearest = findNearestChar(p.x, p.y);
    state.anchorOrder = nearest ? nearest.order : null;
    state.focusOrder = state.anchorOrder;
    hideContextMenu();
    if (container.setPointerCapture) {
      try { container.setPointerCapture(e.pointerId); } catch (_) {}
    }
  };

  const onMove = (e) => {
    if (!state.dragging || e.pointerId !== state.pointerId) return;
    e.preventDefault();
    const p = toLocal(e.clientX, e.clientY);
    if (!state.hasDragged) {
      const moved = Math.hypot(p.x - state.startX, p.y - state.startY);
      if (moved >= 2) state.hasDragged = true;
    }
    if (!state.hasDragged) return;
    const nearest = findNearestChar(p.x, p.y);
    if (!nearest || !Number.isFinite(state.anchorOrder)) return;
    state.focusOrder = nearest.order;
    buildSelectionFromOrders(state.anchorOrder, state.focusOrder);
  };

  const onUp = (e) => {
    if (!state.dragging || e.pointerId !== state.pointerId) return;
    const p = toLocal(e.clientX, e.clientY);
    if (state.hasDragged) {
      const nearest = findNearestChar(p.x, p.y);
      if (nearest && Number.isFinite(state.anchorOrder)) {
        state.focusOrder = nearest.order;
        buildSelectionFromOrders(state.anchorOrder, state.focusOrder);
      }
    } else {
      // Click/tap should not create a selection.
      clearSelection();
      // But still show font info for the clicked character
      const nearest = findNearestChar(p.x, p.y);
      if (nearest) {
        const dx = p.x - (nearest.rect.left + nearest.rect.width * 0.5);
        const dy = p.y - (nearest.rect.top + nearest.rect.height * 0.5);
        const dist = Math.hypot(dx, dy);
        if (dist < Math.max(nearest.rect.height, 20)) {
          emitFontInfo(nearest);
        } else {
          emitFontInfo(null);
        }
      } else {
        emitFontInfo(null);
      }
    }
    state.dragging = false;
    if (container.releasePointerCapture) {
      try { container.releasePointerCapture(e.pointerId); } catch (_) {}
    }
    state.pointerId = null;
  };

  container.addEventListener('pointerdown', onDown, true);
  container.addEventListener('pointermove', onMove, true);
  container.addEventListener('pointerup', onUp, true);
  container.addEventListener('pointercancel', onUp, true);

  // Update cursor based on whether hovering over text
  container.addEventListener('pointermove', (e) => {
    if (state.dragging) return; // Don't update cursor while dragging
    const p = toLocal(e.clientX, e.clientY);
    const overText = isOverText(p.x, p.y);
    container.style.cursor = overText ? 'text' : 'default';
  }, true);

  container.addEventListener('keydown', async (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = (e.key || '').toLowerCase();

    if (!mod && e.shiftKey && (key === 'arrowright' || key === 'arrowleft')) {
      const model = container.__pdfTextSelectionModel;
      if (!model || !Array.isArray(model.charByOrder) || model.charByOrder.length === 0) return;
      const selectable = getSelectableChars().sort((a, b) => a.order - b.order);
      if (!selectable.length) return;
      e.preventDefault();
      let anchor = state.anchorOrder;
      let focus = state.focusOrder;
      if (!Number.isFinite(anchor) || !Number.isFinite(focus)) {
        if (key === 'arrowright') {
          anchor = selectable[0].order;
          focus = selectable[0].order;
        } else {
          anchor = selectable[selectable.length - 1].order;
          focus = selectable[selectable.length - 1].order;
        }
      }
      let focusIdx = selectable.findIndex(c => c.order === focus);
      if (focusIdx < 0) {
        focusIdx = selectable.findIndex(c => c.order > focus);
        if (focusIdx < 0) focusIdx = selectable.length - 1;
      }
      focusIdx += (key === 'arrowright') ? 1 : -1;
      if (focusIdx < 0) focusIdx = 0;
      if (focusIdx >= selectable.length) focusIdx = selectable.length - 1;
      focus = selectable[focusIdx].order;
      buildSelectionFromOrders(anchor, focus);
      return;
    }

    if (!mod) return;
    if (key === 'a') {
      const selectable = getSelectableChars().sort((a, b) => a.order - b.order);
      if (!selectable.length) return;
      e.preventDefault();
      const first = selectable[0];
      const last = selectable[selectable.length - 1];
      if (first && last && Number.isFinite(first.order) && Number.isFinite(last.order)) {
        buildSelectionFromOrders(first.order, last.order);
      }
      return;
    }
    if (key === 'c') {
      const text = (typeof window !== 'undefined' && window.__pdfCustomSelection && window.__pdfCustomSelection.text) || '';
      if (!text) return;
      e.preventDefault();
      await copyTextToClipboard(text);
    }
  });

  container.addEventListener('copy', (e) => {
    const text = (typeof window !== 'undefined' && window.__pdfCustomSelection && window.__pdfCustomSelection.text) || '';
    if (!text) return;
    e.preventDefault();
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', text);
    }
  });

  container.addEventListener('contextmenu', (e) => {
    const text = (typeof window !== 'undefined' && window.__pdfCustomSelection && window.__pdfCustomSelection.text) || '';
    if (!text) return;
    e.preventDefault();
    showContextMenu(e.clientX, e.clientY);
  });

  container.addEventListener('dblclick', (e) => {
    const isEditMode = typeof window !== 'undefined' && !!(
      (window.textEditor && window.textEditor.isEditMode) ||
      (window.editorV2 && window.editorV2.editMode) ||
      window.__PDF_EDIT_MODE_ENABLED
    );
    if (isEditMode) return;
    const p = toLocal(e.clientX, e.clientY);
    const nearest = findNearestChar(p.x, p.y);
    if (!nearest) return;
    e.preventDefault();
    hideContextMenu();
    buildWordSelectionFromChar(nearest);
  }, true);

  container.addEventListener('click', (e) => {
    // Triple-click selects sentence.
    if (e.detail !== 3) return;
    const isEditMode = typeof window !== 'undefined' && !!(
      (window.textEditor && window.textEditor.isEditMode) ||
      (window.editorV2 && window.editorV2.editMode) ||
      window.__PDF_EDIT_MODE_ENABLED
    );
    if (isEditMode) return;
    const p = toLocal(e.clientX, e.clientY);
    const nearest = findNearestChar(p.x, p.y);
    if (!nearest) return;
    e.preventDefault();
    hideContextMenu();
    buildSentenceSelectionFromChar(nearest);
  }, true);

  window.addEventListener('pointerdown', (e) => {
    const target = e && e.target;
    if (target && typeof target.closest === 'function' && target.closest('.pdf-selection-context-menu')) {
      return;
    }
    hideContextMenu();
  }, true);
  window.addEventListener('resize', () => hideContextMenu(), true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideContextMenu();
  }, true);
}

function renderTextSelectionLayer(outCont, width, height, runs, pageBoxX, pageBoxY) {
  const offsetX = pageBoxX || 0;
  const offsetY = pageBoxY || 0;
  if (!outCont)
    return;
  const outContStyle = (typeof window !== 'undefined' && outCont instanceof HTMLElement)
    ? window.getComputedStyle(outCont)
    : null;
  if (!outContStyle || outContStyle.position === 'static') {
    outCont.style.position = 'relative';
  }
  const isEditMode = typeof window !== 'undefined' && (
    !!window.__PDF_FORCE_EDIT_TEXT_LAYER ||
    !!(window.textEditor && window.textEditor.isEditMode) ||
    !!(window.editorV2 && window.editorV2.editMode) ||
    !!window.__PDF_EDIT_MODE_ENABLED
  );
  outCont.dataset.pageWidth = String(width);
  outCont.dataset.pageHeight = String(height);

  // Remove old edit-layer if it exists (legacy)
  const oldEditLayer = outCont.querySelector('.edit-layer');
  if (oldEditLayer && oldEditLayer.parentNode) oldEditLayer.parentNode.removeChild(oldEditLayer);

  // ALWAYS use model-based custom selection for both view and edit modes
  // This ensures consistent positioning regardless of zoom transforms
  const oldTextLayer = outCont.querySelector('.text-layer');
  if (oldTextLayer && oldTextLayer.parentNode) oldTextLayer.parentNode.removeChild(oldTextLayer);
  const model = buildModelSelectionData(runs, width, height, offsetX, offsetY);
  applyEditorSelectionPatches(outCont, model);
  outCont.__pdfTextSelectionModel = model;
  installModelSelectionEngine(outCont);
  clearCustomSelectionOverlay(outCont);

  // Store edit mode state for selection behavior
  if (isEditMode) {
    outCont.__pdfTextSelectionEditMode = true;
  } else {
    delete outCont.__pdfTextSelectionEditMode;
  }
  return;
}

if (typeof window !== 'undefined') {
  window.multiplyMatrix = multiplyMatrix;
  window.translationMatrix = translationMatrix;
  window.transformPoint = transformPoint;
  window.identity = identity;
  window.clamp01 = clamp01;
  window.rgbToCss = rgbToCss;
  window.cmykToRgb = cmykToRgb;
  window.componentsToRGB = componentsToRGB;
  window.decodeUtf16BeHexString = decodeUtf16BeHexString;
  window.renderPage = renderPage;
  window.__pdfClearSelectionForContainer = (container) => {
    if (!container || !(container instanceof HTMLElement)) return false;

    try {
      clearCustomSelectionOverlay(container);
    } catch (_) {}

    const overlay = container.querySelector('.custom-selection-overlay');
    if (overlay) {
      overlay.innerHTML = '';
      overlay.style.display = 'none';
    }

    const state = container.__modelSelectionState;
    if (state) {
      state.dragging = false;
      state.pointerId = null;
      state.hasDragged = false;
      state.anchorOrder = null;
      state.focusOrder = null;
    }

    const menu = document.querySelector('.pdf-selection-context-menu');
    if (menu && menu.parentNode) menu.parentNode.removeChild(menu);

    try {
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.rangeCount > 0 && typeof sel.removeAllRanges === 'function') {
        let touchesContainer = false;
        for (let i = 0; i < sel.rangeCount; i++) {
          const r = sel.getRangeAt(i);
          const node = r && r.commonAncestorContainer;
          const el = node && node.nodeType === 1 ? node : (node && node.parentElement);
          if (el && container.contains(el)) {
            touchesContainer = true;
            break;
          }
        }
        if (touchesContainer) sel.removeAllRanges();
      }
    } catch (_) {}

    if (typeof window !== 'undefined') window.__pdfCustomSelection = null;
    return true;
  };
  window.__pdfHasDoInterpreter = true;
  window.getLastRenderedCanvas = () => lastRenderedCanvas;
  window.setTextRenderDebug = (flag = true) => { window.PDF_TEXT_DEBUG = !!flag; textRenderDebug = !!flag; };
  window.saveRenderedPageAsImage = (type = 'image/png', quality) => {
    if (!lastRenderedCanvas)
      return null;
    try {
      return lastRenderedCanvas.toDataURL(type, quality);
    } catch (err) {
      console.error('[renderPage] Failed to export canvas:', err);
      return null;
    }
  };
}

if (typeof window !== 'undefined' && typeof window.setOperatorDependencies === 'function') {
  window.setOperatorDependencies({ tokenize: window.tokenize, VectorRenderer: window.VectorRenderer });
}
