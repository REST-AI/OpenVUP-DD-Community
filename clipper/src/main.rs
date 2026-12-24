use std::{env, io};

fn main() -> io::Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.as_slice() {
        [] => dd_clipper::run(),
        [action, input, edit] if action == "finish" => {
            dd_clipper::finish(input.into(), edit.into())
        }
        _ => Err(io::Error::other(
            "usage: dd-clipper finish <source.mp4> <edit.json>",
        )),
    }
}
