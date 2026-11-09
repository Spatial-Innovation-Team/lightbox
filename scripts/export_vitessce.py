"""Export the 1 mm centre crop of one section as pyramidal OME-TIFFs for Vitessce.
Usage: python scripts/export_vitessce.py <section.zarr> <output_prefix>
<sec>_img.ome.tif : uint16 (C,Y,X) = DAPI, ATP1A1/CD45/E-Cadherin, 18S, alphaSMA/Vimentin, H&E R, H&E G, H&E B
<sec>_seg.ome.tif : uint32 (C,Y,X) = Cells
<sec>_genes.ome.tif : uint16 (C,Y,X) = one smoothed transcript density channel per gene in MARKER_GENES
"""
import sys, numpy as np, spatialdata as sd, tifffile, warnings
from scipy.ndimage import gaussian_filter
warnings.simplefilter("ignore")
zarr, outprefix = sys.argv[1], sys.argv[2]
SIZE_UM, PX, DS = 1000.0, 0.2125, 2
MARKER_GENES = ["EPCAM", "KRT5", "CD3E", "CD68", "ACTA2", "PECAM1", "MS4A1", "ESR1", "PGR", "ERBB2", "MKI67", "GATA3"]
MIN_QV = 20  # same transcript quality cut-off as the QC analysis
GENE_SIGMA_PX, GENE_SCALE = 1.0, 1000  # smoothing of single transcripts; scale keeps low densities in uint16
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
seg = cells[np.newaxis]

tx = s.points["transcripts"]
tx = tx[(tx.x >= x0 * PX) & (tx.x < x1 * PX) & (tx.y >= y0 * PX) & (tx.y < y1 * PX) & (tx.qv >= MIN_QV)][["x", "y", "feature_name"]].compute()
tx_gene = tx.feature_name.astype(str)
keep = tx_gene.isin(MARKER_GENES).values
row, col = ((tx.y.values[keep] / PX - y0) / DS).astype(int), ((tx.x.values[keep] / PX - x0) / DS).astype(int)
channel = tx_gene[keep].map({g: i for i, g in enumerate(MARKER_GENES)}).values.astype(int)
inside = (row < H) & (col < W)
counts = np.zeros((len(MARKER_GENES), H, W), np.float32)
np.add.at(counts, (channel[inside], row[inside], col[inside]), 1)
genes = np.stack([gaussian_filter(c, GENE_SIGMA_PX) for c in counts]) * GENE_SCALE
genes = np.clip(genes, 0, 65535).astype(np.uint16)

def reduce_level(arr, factor, pool):
    if pool == "stride":
        return arr[:, ::factor, ::factor]  # nearest neighbour keeps label ids intact
    pad_h, pad_w = -arr.shape[1] % factor, -arr.shape[2] % factor
    padded = np.pad(arr, ((0, 0), (0, pad_h), (0, pad_w)), mode="edge")
    c, h, w = padded.shape
    return padded.reshape(c, h // factor, factor, w // factor, factor).mean((2, 4)).astype(arr.dtype)  # keeps sparse signal

def write(path, arr, names, name, levels=3, pool="stride"):
    md = {"axes": "CYX", "Name": name, "Channel": {"Name": names},
          "PhysicalSizeX": PX * DS, "PhysicalSizeXUnit": "µm", "PhysicalSizeY": PX * DS, "PhysicalSizeYUnit": "µm"}
    with tifffile.TiffWriter(path, bigtiff=True) as tif:
        opts = dict(tile=(512, 512), compression="zlib", photometric="minisblack")
        tif.write(arr, subifds=levels - 1, metadata=md, **opts)
        for l in range(1, levels):
            f = 2 ** l
            tif.write(reduce_level(arr, f, pool), subfiletype=1, **opts)
write(outprefix + "_img.ome.tif", img, chans, "Morphology and H&E")
write(outprefix + "_seg.ome.tif", seg, ["Cells"], "Segmentation")
write(outprefix + "_genes.ome.tif", genes, MARKER_GENES, "Marker genes", pool="mean")
print(outprefix, img.shape, "cells", len(np.unique(cells)) - 1, "marker transcripts", int(counts.sum()),
      dict(zip(MARKER_GENES, counts.sum((1, 2)).astype(int).tolist())))
