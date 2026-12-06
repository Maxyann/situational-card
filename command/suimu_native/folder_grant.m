// Ask the user to select exactly their configured vocabulary folder.
// A security-scoped URL is consumed in this process, where SQLite also runs.
#import <AppKit/AppKit.h>

static NSURL *activeFolder;
static BOOL activeScope;

static BOOL equalFolder(NSURL *first, NSURL *expected) {
    return [[first URLByStandardizingPath].path isEqualToString:[expected URLByStandardizingPath].path];
}

static void retainFolder(NSURL *url) {
    activeFolder = url;
    activeScope = [url startAccessingSecurityScopedResource];
}

void suimu_release(void) {
    if (activeScope) [activeFolder stopAccessingSecurityScopedResource];
    activeScope = NO;
    activeFolder = nil;
}

static void saveGrant(NSURL *url, NSURL *file) {
    NSData *data = [url bookmarkDataWithOptions:NSURLBookmarkCreationWithSecurityScope
                 includingResourceValuesForKeys:nil relativeToURL:nil error:nil];
    if (!data) data = [url bookmarkDataWithOptions:0 includingResourceValuesForKeys:nil relativeToURL:nil error:nil];
    if (data && [data writeToURL:file options:NSDataWritingAtomic error:nil]) {
        [[NSFileManager defaultManager] setAttributes:@{NSFilePosixPermissions:@0600}
                                         ofItemAtPath:file.path error:nil];
    }
}

int suimu_grant(const char *expectedPath, const char *bookmarkPath, int prompt) {
    @autoreleasepool {
        suimu_release();
        NSURL *expected = [NSURL fileURLWithPath:[NSString stringWithUTF8String:expectedPath] isDirectory:YES];
        NSURL *file = [NSURL fileURLWithPath:[NSString stringWithUTF8String:bookmarkPath]];
        if (!prompt) {
            NSData *data = [NSData dataWithContentsOfURL:file];
            if (!data) return 0;
            BOOL stale = NO;
            NSURL *url = [NSURL URLByResolvingBookmarkData:data
                options:NSURLBookmarkResolutionWithSecurityScope | NSURLBookmarkResolutionWithoutUI
                relativeToURL:nil bookmarkDataIsStale:&stale error:nil];
            if (!url) url = [NSURL URLByResolvingBookmarkData:data options:NSURLBookmarkResolutionWithoutUI
                relativeToURL:nil bookmarkDataIsStale:&stale error:nil];
            if (!url || !equalFolder(url, expected)) return 0;
            retainFolder(url);
            if (stale) saveGrant(url, file);
            return 1;
        }

        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [NSApp activateIgnoringOtherApps:YES];
        NSOpenPanel *panel = [NSOpenPanel openPanel];
        panel.title = @"随幕 · 连接 Situational Card 项目词库";
        panel.message = @"请选择 Situational Card 项目中的 data 文件夹。标记的字幕将保存在这里。";
        panel.prompt = @"使用此文件夹";
        panel.canChooseFiles = NO;
        panel.canChooseDirectories = YES;
        panel.canCreateDirectories = NO;
        panel.allowsMultipleSelection = NO;
        panel.directoryURL = expected;
        if ([panel runModal] != NSModalResponseOK) return -1;
        if (!equalFolder(panel.URL, expected)) return -2;
        retainFolder(panel.URL);
        saveGrant(panel.URL, file);
        return 1;
    }
}
