fn main() {
    println!("cargo:rerun-if-changed=../client");
    println!("cargo:rerun-if-changed=../tools/bot-page.js");
    println!("cargo:rerun-if-changed=../tools/launcher/icon.ico");
    println!("cargo:rerun-if-changed=Cargo.toml");

    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("../tools/launcher/icon.ico");
        res.set("ProductName", "Fear & Hunger Together");
        res.set("FileDescription", "Fear & Hunger Together");
        res.set("OriginalFilename", "Fear & Hunger Together.exe");
        res.set("InternalName", "Fear & Hunger Together");
        res.set("CompanyName", "Fear & Hunger Together");
        res.set("LegalCopyright", "MIT License");
        res.set_manifest(
            r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="1.0.0.0" processorArchitecture="*" name="FearAndHungerTogether" type="win32"/>
  <description>Fear &amp; Hunger Together</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>
    </application>
  </compatibility>
</assembly>"#,
        );
        if let Err(e) = res.compile() {
            println!("cargo:warning=winresource skipped: {}", e);
        }
    }
}
