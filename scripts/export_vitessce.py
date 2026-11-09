"""Export the 1 mm centre crop of one section as pyramidal OME-TIFFs for Vitessce.
Usage: python scripts/export_vitessce.py <section.zarr> <cells.parquet> <output_prefix>
<sec>_img.ome.tif : uint16 (C,Y,X) = DAPI, ATP1A1/CD45/E-Cadherin, 18S, alphaSMA/Vimentin, H&E R, H&E G, H&E B
<sec>_seg.ome.tif : uint32 (C,Y,X) = Cells, QC fail (same cell ids; QC fail only holds failing cells)
"""
import sys, numpy as np, pandas as pd, spatialdata as sd, tifffile, warnings
warnings.simplefilter("ignore")
zarr, cells_pq, outprefix = sys.argv[1], sys.argv[2], sys.argv[3]
SIZE_UM, PX, DS = 1000.0, 0.2125, 2
s = sd.read_zarr(zarr)
xy = s.tables["table"].obsm["spatial"] / PX
cx, cy = np.median(xy, 0); h = SIZE_UM / PX / 2
x0, y0, x1, y1 = int(cx - h), int(cy - h), int(cx + h), int(cy + h)
he = sd.rasterize(s.images["he_image"], axes=("x", "y"), min_coordinate=[x0, y0], max_coordinate=[x1, y1],
                  target_coordinate_system="global", target_unit_to_pixels=1.0)
he = np.asarray(he.data.compute())[:, ::DS, ::DS].astype(np.uint16) * 257
mf = s.images["morphology_focus"]["scale0"].image
morph = np.asarray(mf.isel(y=slice(y0, y1, DS), x=slice(x0, x1, DS)).data.compute()).astype(np.uint16)
H, W = min(he.shape[1], morph.shape[1]), min(he.shape[2], morph.shape[2])
img = np.concatenate([morph[:, :H, :W], he[:, :H, :W]], 0)
chans = [str(c) for c in mf.coords["c"].values] + ["H&E R", "H&E G", "H&E B"]
cells = np.asarray(s.labels["cell_labels"]["scale0"].image[y0:y1:DS, x0:x1:DS].data.compute())[:H, :W].astype(np.uint32)
c = pd.read_parquet(cells_pq)
fail = ((c.transcript_count < 10) | (c.num_nuclei.fillna(0) == 0)
        | (c.similarity_nucleus_cell_p_value < 0.05) | (c.border_admixture_p_value < 0.05))
failset = np.zeros(int(cells.max()) + 1, bool)
lab = c.cell_labels.astype(int).values; ok = lab < failset.size
failset[lab[ok & fail.values]] = True
qc = np.where(failset[cells], cells, 0).astype(np.uint32)
seg = np.stack([cells, qc])

def write(path, arr, names, levels=3):
    md = {"axes": "CYX", "Channel": {"Name": names},
          "PhysicalSizeX": PX * DS, "PhysicalSizeXUnit": "µm", "PhysicalSizeY": PX * DS, "PhysicalSizeYUnit": "µm"}
    with tifffile.TiffWriter(path, bigtiff=True) as tif:
        opts = dict(tile=(512, 512), compression="zlib", photometric="minisblack")
        tif.write(arr, subifds=levels - 1, metadata=md, **opts)
        for l in range(1, levels):
            f = 2 ** l
            tif.write(arr[:, ::f, ::f], subfiletype=1, **opts)  # nearest-neighbour keeps label ids intact
write(outprefix + "_img.ome.tif", img, chans)
write(outprefix + "_seg.ome.tif", seg, ["Cells", "QC fail"])
print(outprefix, img.shape, "cells", len(np.unique(cells)) - 1, "fail", len(np.unique(qc)) - 1)
