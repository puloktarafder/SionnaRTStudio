"""RSRP-equivalent of ray-traced received power under explicit assumptions.

Sionna RT reports total received power over the resolved propagation paths
(the power of the whole configured TX signal). Modem RSRP is the linear
average power of a single reference-signal resource element (RE) — NR SS-RSRP
per TS 38.215 §5.1.1, LTE RSRP per TS 36.214 §5.1.1. Comparing the two
directly is off by the number of REs that share the transmit power.

With the TX power defined as total channel power and a flat power spectral
density across N_PRB resource blocks (12 subcarriers each):

    RSRP_eq = P_rx,total − 10·log10(12 · N_PRB) + G_UE − L_UE

With the TX power defined per RE (EPRE), the bandwidth term is omitted.
Every assumption is returned so it can be recorded with the experiment.
"""
from __future__ import annotations

import math
from typing import Any

from .nr_config import resolve_fr1_resource_grid

# TS 36.101 Table 5.6-1: LTE channel bandwidth [MHz] -> transmission bandwidth [RB].
LTE_PRBS: dict[float, int] = {1.4: 6, 3.0: 15, 5.0: 25, 10.0: 50, 15.0: 75, 20.0: 100}


def resolve_rsrp_model(model: Any) -> dict[str, Any]:
    """Resolve an RsrpEquivalentModel into the numbers actually applied."""
    reference = model.txPowerReference
    grid = model.resourceGrid
    num_prb = model.numPrb
    prb_source = "explicit numPrb" if num_prb is not None else None

    if reference == "total_channel_power" and num_prb is None:
        bandwidth = float(model.channelBandwidthMhz)
        if grid == "lte":
            match = next((prb for bw, prb in LTE_PRBS.items() if abs(bw - bandwidth) < 1e-6), None)
            if match is None:
                allowed = ", ".join(f"{bw:g}" for bw in LTE_PRBS)
                raise ValueError(f"Unsupported LTE channel bandwidth {bandwidth:g} MHz. Allowed: {allowed} MHz")
            num_prb = match
            prb_source = "TS 36.101 Table 5.6-1"
        else:
            if abs(bandwidth - round(bandwidth)) > 1e-6:
                raise ValueError("NR FR1 channel bandwidth must be a whole number of MHz")
            num_prb = resolve_fr1_resource_grid(int(round(bandwidth)), int(model.subcarrierSpacingKhz) * 1000).num_prb
            prb_source = "TS 38.104 Table 5.3.2-1"

    if reference == "total_channel_power":
        num_re = 12 * int(num_prb)
        per_re_offset_db = -10.0 * math.log10(num_re)
    else:
        num_re = None
        per_re_offset_db = 0.0
    ue_term_db = float(model.ueAntennaGainDbi) - float(model.ueLossDb)

    assumptions = [
        "RSRP-equivalent is a model quantity derived from Sionna total received power; it is not a simulated reference-signal measurement.",
        "Received power is the non-coherent sum of all resolved path powers (local-mean, wideband); small-scale fading and modem L1/L3 filtering are not modelled.",
    ]
    if reference == "total_channel_power":
        assumptions.append(
            f"TX power is total channel power spread with a flat PSD over {num_re} REs ({num_prb} PRB × 12); "
            "reference-signal power boosting (e.g. ss-PBCH-BlockPower vs PDSCH EPRE, CRS boosting) is not applied."
        )
    else:
        assumptions.append("TX power is interpreted as energy per resource element (EPRE) of the reference signal; no bandwidth term is applied.")
    assumptions.append(
        f"UE antenna gain {float(model.ueAntennaGainDbi):+.1f} dBi and UE losses {float(model.ueLossDb):.1f} dB are applied as a constant term "
        "(handset pattern, body loss and orientation are not modelled)."
    )

    return {
        "txPowerReference": reference,
        "resourceGrid": grid,
        "channelBandwidthMhz": model.channelBandwidthMhz,
        "subcarrierSpacingKhz": int(model.subcarrierSpacingKhz),
        "numPrb": int(num_prb) if num_prb is not None else None,
        "numPrbSource": prb_source,
        "numResourceElements": num_re,
        "perResourceElementOffsetDb": per_re_offset_db,
        "ueAntennaGainDbi": float(model.ueAntennaGainDbi),
        "ueLossDb": float(model.ueLossDb),
        "totalOffsetDb": per_re_offset_db + ue_term_db,
        "formula": "RSRP_eq = P_rx,total + perResourceElementOffsetDb + ueAntennaGainDbi − ueLossDb",
        "assumptions": assumptions,
    }


def rsrp_equivalent_dbm(total_rx_power_dbm: float | None, resolved: dict[str, Any]) -> float | None:
    if total_rx_power_dbm is None or not math.isfinite(float(total_rx_power_dbm)):
        return None
    return float(total_rx_power_dbm) + float(resolved["totalOffsetDb"])
