# User-local tools. Source from any cwd; paths follow this repo.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.acdev/bin:$HOME/.local/bin:$PATH"
export LD_LIBRARY_PATH="$HOME/.local/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export ACDEV_INSTALL="${ACDEV_INSTALL:-$HOME/.acdev}"
# Software Vulkan (lavapipe) so acdev runtime can draw without a GPU driver.
if [ -f "$HOME/.local/share/vulkan/icd.d/lvp_icd.json" ]; then
  export VK_DRIVER_FILES="$HOME/.local/share/vulkan/icd.d/lvp_icd.json"
  export VK_ICD_FILENAMES="$VK_DRIVER_FILES"
fi
export ONLYOFFICE_WORK_ROOT="$ROOT"
export ONLYOFFICE_DS_ROOT="$ROOT/vendor/documentserver-v10.0.0/var/www/onlyoffice/documentserver"
