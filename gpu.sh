#!/usr/bin/env bash
# Hardware transcoding for Jellyfin. Finds the graphics cards, says which driver packages they
# need, and tests what jellyfin-ffmpeg can do with them as the jellyfin user (encoding, decoding,
# HDR tone mapping), so Jellyfin is only told to use what works. No monitor is needed for any of
# it. install.sh installs this as /usr/lib/wapa-box/gpu and runs it, and so do
# wapa-box-gpu.service at boot and setup.sh's gpu step.
#   gpu packages   the packages this machine's GPUs need (only ones pacman has)
#   gpu setup      lets the jellyfin user use the GPUs, then tests them (as root)
#   gpu probe      only tests; the result goes to /var/lib/wapa-box/gpu.json
# The result's "jellyfin" part is the encoding settings to give Jellyfin, which setup.sh and the
# System page apply through Jellyfin's API.
set -uo pipefail

OUT=${WAPA_GPU:-/var/lib/wapa-box/gpu.json}
SYS=${WAPA_SYSFS:-/sys}
DEV=${WAPA_DEV:-/dev}
FFMPEG=${WAPA_FFMPEG:-}
if [[ -z $FFMPEG ]]; then
  for f in /usr/lib/jellyfin-ffmpeg/ffmpeg /usr/share/jellyfin-ffmpeg/ffmpeg; do if [[ -x $f ]]; then FFMPEG=$f; break; fi; done
fi

# ---------- Finding the cards ----------

# One line per graphics card: vendor, PCI address, PCI device id, kernel driver, render node.
cards() {
  local d class vendor id driver node
  for d in "$SYS"/bus/pci/devices/*; do
    [[ -r $d/class ]] || continue
    class=$(<"$d/class")
    [[ $class == 0x03* ]] || continue   # display controllers: VGA, 3D, and other
    case $(<"$d/vendor") in
      0x8086) vendor=intel ;;
      0x1002) vendor=amd ;;
      0x10de) vendor=nvidia ;;
      *) continue ;;
    esac
    id=$(<"$d/device")
    driver=none
    if [[ -e $d/driver ]]; then driver=$(basename "$(readlink -f "$d/driver")"); fi
    node=$(find "$d/drm" -maxdepth 1 -name 'renderD*' -printf '%f\n' 2>/dev/null | head -n 1)
    printf '%s %s %s %s %s\n' "$vendor" "${d##*/}" "$id" "$driver" "${node:+$DEV/dri/$node}"
  done
}
card_name() {   # PCI address, vendor
  local n=''
  if command -v lspci >/dev/null; then n=$(lspci -mm -s "$1" 2>/dev/null | awk -F'"' '{print $6}'); fi
  printf '%s\n' "${n:-${2^} graphics}"
}

# ---------- Packages ----------

have() { pacman -Si "$1" >/dev/null 2>&1 || pacman -Q "$1" >/dev/null 2>&1; }
# The first of these names that pacman knows (packages get renamed now and then).
first() { local p; for p in "$@"; do if have "$p"; then printf '%s\n' "$p"; return; fi; done; }

packages() {
  local vendor seen=''
  printf '%s\n' jellyfin-ffmpeg pciutils
  while read -r vendor _; do
    [[ " $seen " == *" $vendor "* ]] && continue
    seen+=" $vendor"
    case $vendor in
      # VA-API (iHD for Broadwell and newer, i965 for older), QSV's runtimes (oneVPL for Tiger Lake
      # and newer, Media SDK before), and OpenCL for HDR tone mapping.
      intel) first intel-media-driver; first libva-intel-driver; first vpl-gpu-rt onevpl-intel-gpu
             first intel-media-sdk; first intel-compute-runtime; first libva-utils ;;
      # VA-API from Mesa (its own package on older Mesa) and RADV Vulkan for HDR tone mapping.
      amd) first mesa; first libva-mesa-driver; first vulkan-radeon; first libva-utils ;;
      # NVENC needs NVIDIA's own driver, which setup.sh's gpu step installs: which one depends
      # on the card and the kernel, and it needs a restart.
      nvidia) if [[ -e $SYS/module/nvidia ]]; then first nvidia-utils; fi ;;
    esac
  done < <(cards)
}

# ---------- Tests ----------

as_jf() { timeout 60 runuser -u jellyfin -- "$@" </dev/null; }
# A second of test picture through jellyfin-ffmpeg, output thrown away. True if it worked.
ff() { as_jf "$FFMPEG" -hide_banner -nostdin -v error "$@" -f null - >/dev/null 2>&1; }
TEST=(-f lavfi -i testsrc2=size=640x360:rate=25:duration=1)
TINY=(-f lavfi -i nullsrc=size=64x64:duration=0.04)

# VA-API's decoders, from vainfo's list of profiles that decode (VLD).
vaapi_decoders() {   # vainfo output
  local p
  p=$(awk -F: '/VAEntrypointVLD/ { gsub(/[[:space:]]/, "", $1); print $1 }' <<<"$1")
  grep -qE '^VAProfileH264(Main|High|ConstrainedBaseline)$' <<<"$p" && echo h264
  grep -qx VAProfileHEVCMain <<<"$p" && echo hevc
  grep -qx VAProfileVP9Profile0 <<<"$p" && echo vp9
  grep -qx VAProfileAV1Profile0 <<<"$p" && echo av1
  grep -qE '^VAProfileMPEG2(Main|Simple)$' <<<"$p" && echo mpeg2video
  grep -qE '^VAProfileVC1(Advanced|Main|Simple)$' <<<"$p" && echo vc1
  grep -qx VAProfileVP8Version0_3 <<<"$p" && echo vp8
  grep -qx VAProfileHEVCMain10 <<<"$p" && echo hevc10
  grep -qx VAProfileVP9Profile2 <<<"$p" && echo vp910
}

# NVIDIA has no vainfo, so make tiny samples in software and try NVIDIA's decoders on them.
nvidia_decoders() {
  local dir codec name
  dir=$(mktemp -d)
  chmod 755 "$dir"
  make() { "$FFMPEG" -hide_banner -nostdin -v error -f lavfi -i testsrc2=size=320x240:rate=25:duration=0.2 "${@:2}" -y "$dir/$1.mkv" >/dev/null 2>&1; }
  make h264 -c:v libx264 -pix_fmt yuv420p
  make hevc -c:v libx265 -pix_fmt yuv420p -x265-params log-level=error
  make hevc10 -c:v libx265 -pix_fmt yuv420p10le -x265-params log-level=error
  make vp9 -c:v libvpx-vp9 -pix_fmt yuv420p
  make vp910 -c:v libvpx-vp9 -pix_fmt yuv420p10le -profile:v 2
  make av1 -c:v libsvtav1 -pix_fmt yuv420p
  make mpeg2video -c:v mpeg2video
  chmod 644 "$dir"/*.mkv 2>/dev/null
  for name in h264 hevc vp9 av1 mpeg2video hevc10 vp910; do
    codec=${name%10}
    if [[ -s $dir/$name.mkv ]] && ff -c:v "${codec}_cuvid" -i "$dir/$name.mkv"; then echo "$name"; fi
  done
  # VC-1 can't be made in software, and every NVDEC generation decodes it.
  echo vc1
  rm -rf -- "$dir"
}

# Tests one card. Prints one JSON object: what works, and what doesn't and why.
test_card() {   # vendor, PCI address, device id, driver, render node
  local vendor=$1 pci=$2 id=$3 driver=$4 node=${5:-} method=none info='' problem='' tonemap=false c
  local enc=() dec=()
  if [[ $vendor == nvidia ]]; then
    if [[ $driver != nvidia ]]; then
      if (( id >= 0x1e00 )); then
        problem="NVIDIA's driver isn't installed (the card uses ${driver/none/no driver}). ./setup.sh gpu installs it."
      else
        problem="NVIDIA's driver isn't installed (the card uses ${driver/none/no driver}). This card is older than the GTX 16 and RTX 20 series, so it needs NVIDIA's older driver from the AUR; see the Arch wiki's NVIDIA page."
      fi
    elif ! ff -init_hw_device cuda=cu:0 "${TINY[@]}"; then
      problem="NVIDIA's driver is installed but CUDA doesn't start for the jellyfin user. Restart the server if the driver was just installed or updated."
    else
      info=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -n 1)
      info=${info:+NVIDIA driver $info}
      for c in h264 hevc av1; do if ff -init_hw_device cuda=cu:0 "${TEST[@]}" -c:v "${c}_nvenc"; then enc+=("$c"); fi; done
      if (( ${#enc[@]} )); then
        method=nvenc
        mapfile -t dec < <(nvidia_decoders)
        # CUDA does the tone mapping, on every card that decodes 10-bit HEVC.
        if [[ " ${dec[*]} " == *" hevc10 "* ]]; then tonemap=true; fi
      else
        problem="NVIDIA's encoder (NVENC) didn't work. Some cards, like the GT 1030, have none."
      fi
    fi
  elif [[ -z $node ]]; then
    problem="The card has no render device (driver: $driver). Update the kernel, or turn the GPU on in the BIOS."
  elif ! as_jf test -r "$node" -a -w "$node"; then
    problem="The jellyfin user can't use $node; it needs to be in the render group. ./setup.sh gpu (or sudo ./install.sh) adds it."
  else
    local va
    if ! va=$(as_jf vainfo --display drm --device "$node" 2>&1); then
      problem="VA-API doesn't work on $node: $(grep -m1 -iE 'error|fail' <<<"$va" || echo 'no driver answered')."
    else
      info=$(sed -n 's/.*Driver version: *//p' <<<"$va" | head -n 1)
      mapfile -t dec < <(vaapi_decoders "$va")
      # Intel: QSV where it works (Broadwell and newer), VA-API otherwise. AMD: VA-API.
      if [[ $vendor == intel ]]; then
        for c in h264 hevc av1; do
          if ff -init_hw_device "vaapi=va:$node" -init_hw_device qsv=qs@va -filter_hw_device qs "${TEST[@]}" \
               -vf 'format=nv12,hwupload=extra_hw_frames=64' -c:v "${c}_qsv"; then enc+=("$c"); fi
        done
        if (( ${#enc[@]} )); then method=qsv; fi
      fi
      if [[ $method == none ]]; then
        enc=()
        for c in h264 hevc av1; do
          if ff -init_hw_device "vaapi=va:$node" -filter_hw_device va "${TEST[@]}" -vf 'format=nv12,hwupload' -c:v "${c}_vaapi" ||
             ff -init_hw_device "vaapi=va:$node" -filter_hw_device va "${TEST[@]}" -vf 'format=nv12,hwupload' -c:v "${c}_vaapi" -low_power 1; then
            enc+=("$c")
          fi
        done
        if (( ${#enc[@]} )); then method=vaapi; else problem="VA-API decodes on $node, but its encoder didn't work."; fi
      fi
      # Tone mapping: OpenCL on Intel, Vulkan on AMD; only cards that decode 10-bit HEVC.
      if [[ $method != none && " ${dec[*]} " == *" hevc10 "* ]]; then
        if [[ $vendor == intel ]] && ff -init_hw_device "vaapi=va:$node" -init_hw_device opencl=ocl@va "${TINY[@]}"; then tonemap=true; fi
        if [[ $vendor == amd ]] && ff -init_hw_device "drm=dr:$node" -init_hw_device vulkan=vk@dr "${TINY[@]}"; then tonemap=true; fi
      fi
    fi
  fi
  jq -n --arg vendor "$vendor" --arg name "$(card_name "$pci" "$vendor")" --arg pci "$pci" --arg id "$id" --arg driver "$driver" \
    --arg node "$node" --arg method "$method" --arg info "$info" --arg problem "$problem" --argjson tonemap "$tonemap" \
    --args '{vendor: $vendor, name: $name, pci: $pci, id: $id, driver: $driver, node: $node, method: $method, info: $info,
             problem: $problem, tonemap: $tonemap,
             encode: [$ARGS.positional[] | select(startswith("enc:")) | ltrimstr("enc:")],
             decode: [$ARGS.positional[] | select(startswith("dec:")) | ltrimstr("dec:")]}' \
    "${enc[@]/#/enc:}" "${dec[@]/#/dec:}"
}

probe() {
  local list='[]' line chosen problems=()
  if [[ -z $FFMPEG ]]; then problems+=("jellyfin-ffmpeg isn't installed (sudo pacman -S jellyfin-ffmpeg).")
  elif ! id -u jellyfin >/dev/null 2>&1; then problems+=("Jellyfin isn't installed yet.")
  fi
  while read -r line; do
    # shellcheck disable=SC2086  # the five fields of a card's line
    if (( ${#problems[@]} == 0 )); then list=$(jq --argjson c "$(test_card $line)" '. + [$c]' <<<"$list")
    else list=$(jq --arg l "$line" '($l | split(" ")) as $f | . + [{vendor: $f[0], name: "", pci: $f[1], id: $f[2], driver: $f[3], method: "none", problem: "", encode: [], decode: []}]' <<<"$list"); fi
  done < <(cards)
  if [[ $list == '[]' && ${#problems[@]} -eq 0 ]]; then problems+=("No graphics card found, so Jellyfin transcodes on the CPU."); fi
  # The card Jellyfin uses, of the ones that work: AMD first, then Intel, then NVIDIA.
  chosen=$(jq -c 'map(select(.method != "none")) | sort_by({amd: 0, intel: 1, nvidia: 2}[.vendor]) | .[0] // null' <<<"$list")
  mkdir -p "$(dirname "$OUT")"
  jq -n --arg checked "$(date -Is)" --argjson cards "$list" --argjson c "$chosen" --args '
    {checked: $checked, cards: $cards,
     problems: ($ARGS.positional + (if $c == null then [$cards[] | select(.problem != "") | .problem] else [] end)),
     method: ($c.method // "none"), card: ($c.name // null),
     jellyfin: (if $c == null then null else {
       HardwareAccelerationType: $c.method,
       EnableHardwareEncoding: true,
       HardwareDecodingCodecs: [$c.decode[] | select(endswith("10") | not)],
       EnableDecodingColorDepth10Hevc: ($c.decode | index("hevc10") != null),
       EnableDecodingColorDepth10Vp9: ($c.decode | index("vp910") != null),
       AllowHevcEncoding: ($c.encode | index("hevc") != null),
       AllowAv1Encoding: ($c.encode | index("av1") != null),
       EnableTonemapping: $c.tonemap
     } + (if $c.method == "vaapi" then {VaapiDevice: $c.node} elif $c.method == "qsv" then {QsvDevice: $c.node}
          elif $c.method == "nvenc" then {EnableEnhancedNvdecDecoder: true} else {} end) end)}' \
    "${problems[@]}" > "$OUT.new" && chmod 644 "$OUT.new" && mv -f -- "$OUT.new" "$OUT"
  summary
}

# What the probe found, in a few lines for people.
summary() {
  jq -r '
    def names: map({h264: "H.264", hevc: "HEVC", av1: "AV1", vp9: "VP9", vp8: "VP8", mpeg2video: "MPEG-2", vc1: "VC-1",
                    hevc10: "HEVC 10-bit", vp910: "VP9 10-bit"}[.] // .) | join(", ");
    (.cards[] | select(.method != "none") |
      "\(.name): \(.method | ascii_upcase) works (\(.info)). Encodes \(.encode | names); decodes \(.decode | names)." +
      (if .tonemap then " HDR tone mapping works." else "" end)),
    (.problems[] | "Problem: \(.)"),
    (if .method == "none" then "Jellyfin will transcode on the CPU." else "Jellyfin should use: \(.card) (\(.method))." end)' "$OUT"
}

# Lets the jellyfin user open the GPUs, keeps NVIDIA's driver loaded without a display, then tests.
setup() {
  local changed=false g
  if id -u jellyfin >/dev/null 2>&1; then
    for g in render video; do
      if getent group "$g" >/dev/null && ! id -nG jellyfin | tr ' ' '\n' | grep -qx "$g"; then
        usermod -aG "$g" jellyfin 2>/dev/null && changed=true
      fi
    done
  fi
  # Without a display, nothing keeps NVIDIA's driver initialised between transcodes.
  if [[ -e $SYS/module/nvidia ]] && systemctl cat nvidia-persistenced.service >/dev/null 2>&1; then
    systemctl enable --now nvidia-persistenced.service >/dev/null 2>&1 || true
  fi
  probe
  # Jellyfin picks up the new groups when it restarts: now, when a card works, or else at its next
  # restart, which is soon enough when there's nothing to use yet.
  if $changed && [[ $(jq -r '.method // "none"' "$OUT" 2>/dev/null) != none ]] && systemctl is-active --quiet jellyfin.service; then
    echo "Restarting Jellyfin so it can use the GPU"
    systemctl restart jellyfin.service
  fi
}

case ${1:-probe} in
  packages) packages ;;
  setup) setup ;;
  probe) probe ;;
  summary) summary ;;
  *) echo "usage: gpu packages|setup|probe|summary" >&2; exit 2 ;;
esac
