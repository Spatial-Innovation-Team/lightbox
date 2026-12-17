# Glossary

The words Lightbox uses, in its pages and its documentation.

| Term | Meaning |
|---|---|
| Section | One imaged region, stored as one SpatialData. Usually one tissue section; a tissue microarray region can hold several pieces. |
| Segmentation | One segmentation result on a section, named by its method (e.g. vendor, proseg, cellpose). A section can have several. |
| Vendor | The instrument's own segmentation. |
| Unknown | A segmentation whose method isn't named. |
| Cell | One object of a segmentation. Nuclei are not segmentations. |
| QC metric | A value per cell, e.g. HQCR, that rules can filter on. |
| SpoQC map | A per-pixel QC image of a section. |
| Threshold | One limit on one QC metric. |
| Rule | All thresholds together; it decides which cells are kept. |
| Kept / excluded cells | Cells that pass or fail the rule. |
| Segmentation score | The number that ranks the segmentations of a section. |
| Best segmentation | The segmentation with the highest score in a section. |
| Tile | One square in the grid. It shows one segmentation of a section; with best segmentation only, the best segmentation of each section. |
| Flagged | A tile on the bad side of an Overview threshold; shown with a red frame. |
| Decision | What happens to a segmentation downstream: use rule, discard or resegment. |
| Samplesheet | The list of sections to show. |
| Precompute | The one-time step that makes sections open fast. |
| Precompute folder | Where precompute results are saved, next to the samplesheet. |
| Project folder | Samplesheet, precompute folder and decisions together. Share it to share a project. |
| Demo | The public skin project on the website. |
| Example | Synthetic test data made on your computer. |

Avoid: sample, filtered, removed, cache.
