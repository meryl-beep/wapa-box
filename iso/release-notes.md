The wapa-box USB installer, built from @SHA@.

Download the .iso and write it to a USB stick (8 GB or more). Start the computer from it with Secure Boot off. **It erases the computer's whole disk.**

### TL;DR: balenaEtcher (Windows, Mac, Linux)
1. Get balenaEtcher from https://etcher.balena.io and open it.
2. **Flash from file:** pick `wapa-box-…-x86_64.iso`.
3. **Select target:** your USB stick. Everything on it is erased.
4. Press **Flash!** and wait until it says the flash is complete. It checks the stick by itself afterwards.

### Or Rufus (Windows)
1. Get Rufus from https://rufus.ie and open it. It needs no install.
2. **Device:** your USB stick. Everything on it is erased.
3. **Boot selection:** press **SELECT** and pick `wapa-box-…-x86_64.iso`.
4. Leave the rest as it is and press **START**.
5. When it asks how to write the image, pick **Write in DD Image mode**, then **OK**.
6. When it says **READY**, close Rufus and take the stick out.

The rest of the steps: https://github.com/meryl-beep/wapa-box/wiki/Install-from-a-USB-stick

Check the download: `sha256sum -c SHA256SUMS`
