#!/bin/sh
# Install Debian's prebuilt GDAL 3.11.4 on the pinned Python slim-trixie image.
# Trixie ships 3.10.3, which can crash on nonconsecutive GeoPackage IDs
# (OSGeo/gdal#12934). Keep the rest of APT on the image's normal repositories.
set -eu

stage=${1:-}
case "$stage" in
    build) set -- g++ libexpat1 ;;
    runtime) set -- libexpat1 rsync ;;
    *) echo "Usage: install-gdal.sh build|runtime" >&2; exit 2 ;;
esac

packages=$(mktemp -d)
trap 'rm -rf "$packages"' EXIT
chmod 755 "$packages"

# Each row gives the Debian filename, snapshot object ID and SHA-256 from
# the Debian Packages index. The object ID locates the file. APT verifies
# the independent SHA-256 before any package is installed.
while read -r filename object_id sha256; do
    case "$filename" in
        *-dev_*) [ "$stage" = build ] || continue ;;
    esac
    /usr/lib/apt/apt-helper -o Acquire::Retries=3 download-file \
        "https://snapshot.debian.org/file/$object_id" "$packages/$filename" "SHA256:$sha256"
done <<'DEBS'
libgdal37_3.11.4+dfsg-1_amd64.deb 317d0e70055a1af984f8fc4d9bc41ff1d08afe0d 946a22aaa6f6b3c660bd53224dbbfadf8126e09d61f7923e604f40cf76a305e1
gdal-data_3.11.4+dfsg-1_all.deb a78986d2f708b5fc1d6711c00e0ca6ff0ff52aab d947d592db48bf48f5bde9a4c3a2cb57b44314393c3c20345d08ae1b80677018
gdal-plugins_3.11.4+dfsg-1_amd64.deb 9547eb17b9ddcec53a7e26933224a50fab7068fa ebbe5822786d88c12c42cf5edc126bcce13af6bc8451b6765276865757f9ec5b
libavif16_1.3.0-1_amd64.deb a1c096eb59b25f4ed8cb8d732190235be6111285 a13533d08f0d0006299cb462b3a97b8226a9cbacb7fe867e9a55557a2ca40bbd
libaec0_1.1.8-1_amd64.deb 4a3a260ef04f84e59598c1fd3965538f067e1370 458a370f16f040cca4d828cfb156ae5bfbdd74a1bbee6128bbf8488fb8e46f08
libsz2_1.1.8-1_amd64.deb a2cfc36612c4b256ca53880b4a25d310f82c8e0c 33dcfd7d639095f05b30ce08b81520657baa48197bd489574d90169c4ebf4d93
libxml2-16_2.15.4+dfsg-1+b1_amd64.deb 7e9aa21cc1a6de2e3d19ac51127ec5a05e86a0ba f2b4d9acff743ff71f5409ae301452ebbb37d0d8709cf46fc9ec755d7df803ff
libyuv0_0.0.1984.20261118-1_amd64.deb c1831abe4c31f991d7f2249a6537684ada819aff e8731f9e52cf403754057556876973c485688d066009f94dbb3510fdf71fc6e5
libyuv-dev_0.0.1984.20261118-1_amd64.deb e0245573d21c248d01680cdb348591d8f1c2aeeb b46b062ca70147b2a43877624700f95ed5d87884e37780733b4c916fdc00e66a
libgdal-dev_3.11.4+dfsg-1_amd64.deb d46b8986c83a8f60756d75e54a239a12541759cd b262e93e23b32ce1c75939c8ce9c5bba63d1d425ec40514f13b7bd9da6d26e38
libavif-dev_1.3.0-1_amd64.deb 560da4a6134b2654bed15442f0df298633bd37a9 4becb4747262dd447ba2dac6279f495056cb7a07cde1b708c0680471b45fd44e
libaec-dev_1.1.8-1_amd64.deb 1619f96a974a559f6b96c55f23433033893d658b 2e1e1dbbce6f9345917c93ff7781be1f094a1cdbdeae10842b8e5f6f2bc5447c
DEBS

apt-get update
apt-get install --yes --no-install-recommends --no-remove "$@" "$packages"/*.deb
rm -rf /var/lib/apt/lists/*

if [ "$stage" = build ]; then
    test "$(gdal-config --version)" = "3.11.4"
fi
